import net from 'node:net';
import * as Native from 'bun-winapi';
import {
  createAccessorMemoryAdapter,
  createHookBridgeThunk,
  getThunkRegistry,
  HOOK_ACTION,
  HOOK_CALL_HEADER_SIZE,
  HOOK_CALL_ORIG_HEADER_SIZE,
  HOOK_HIT_HEADER_SIZE,
  HOOK_RESUME_SIZE,
  HOOK_SUBTYPE,
  type ThunkHandle,
} from 'bun-thunks';
import {
  createCFunction,
  Kernel32Impl,
  RemoteMemoryAccessor,
  resolveAddress,
  type AddressLike,
  type CTypeOrString,
  type ICallableMemoryAccessor,
  type IMemoryAccessor,
} from 'bun-xffi';
import { IndirectPipeCallHostAccessor } from '../indirect-pipe-call-host-accessor.js';
import { LockableMiddlewareAccessor } from '../lockable-accessor.js';
import {
  encodeFrame,
  FrameDecoder,
  FrameType,
  resolvePipeEndpoint,
} from 'exoproc-ipc';

const TLS_OUT_OF_INDEXES = 0xffffffff;
let nextManagerSeq = 1;

export interface DetourInterceptOptions {
  /**
   * Optional shared NamedPipe name or path (defaults to a unique per-process
   * pipe). Every thread opens its own independent connection on this name so
   * concurrent hits stay lock-free without creating a pipe per hook.
   */
  pipeName?: string;
}

/**
 * `nhook`-style handle wrapping any underlying `DetourHook` (e.g. `MinHook`).
 * Calling `hook.enable()` installs the `bun-thunks` NamedPipe bridge
 * automatically — no detour argument required.
 */
export class DetourInterceptHook<
  TInner extends Native.DetourHook = Native.DetourHook,
>
  extends Native.Hook
{
  public readonly hookId: number;
  public readonly inner: TInner;
  public bridgeHandle?: ThunkHandle;

  constructor(
    manager: DetourInterceptManager<TInner>,
    memory: IMemoryAccessor,
    target: Native.HookTarget,
    hookId: number,
    inner: TInner,
  ) {
    super(manager, memory, target);
    this.hookId = hookId;
    this.inner = inner;
  }
}

export interface DetourInterceptHit<
  TInner extends Native.DetourHook = Native.DetourHook,
> extends Native.HookPoolResult<DetourInterceptHook<TInner>> {
  /** @internal Socket dedicated to the calling thread's pipe connection. */
  readonly _socket: net.Socket;
  /** @internal Pending `ORIG_RESULT` resolver while `callOriginal` is in flight. */
  _pendingOrig?: {
    resolve: (value: bigint) => void;
    reject: (err: Error) => void;
  };
  /** @internal Whether `resume()` has already been sent for this hit. */
  _resumed: boolean;
}

function getTrampolineAddress(inner: Native.DetourHook): bigint {
  const tramp = (inner as { trampoline?: AddressLike | bigint }).trampoline;
  if (tramp === undefined) {
    throw new Error(
      `Underlying hook ${inner.constructor.name} does not expose a trampoline address`,
    );
  }
  return typeof tramp === 'bigint' ? tramp : BigInt(resolveAddress(tramp));
}

function normalizeArgValue(arg: AddressLike | bigint): bigint {
  if (typeof arg === 'bigint') return BigInt.asUintN(64, arg);
  if (typeof arg === 'number') return BigInt.asUintN(64, BigInt(arg));
  return BigInt.asUintN(64, BigInt(resolveAddress(arg)));
}

function installKernel32ImportResolver(
  callable: ICallableMemoryAccessor,
): void {
  const registry = getThunkRegistry(callable);
  registry.useImportResolver((spec) => {
    if (!spec.startsWith('kernel32!')) return undefined;
    const name = spec.slice('kernel32!'.length) as keyof typeof Kernel32Impl;
    const sym = Kernel32Impl[name] as { address?: number } | undefined;
    return sym?.address ? BigInt(sym.address) : undefined;
  });
}

/**
 * Adapts any detour-based `HookManager` (such as `MinHook`) into the
 * `nhook`-style `PollableHookManager` + `InterceptHookManager` API using
 * `bun-thunks` and a single multi-instance NamedPipe endpoint (one TLS pipe
 * `HANDLE` per target thread — lock-free and deadlock-free).
 */
export class DetourInterceptManager<
  TInner extends Native.DetourHook = Native.DetourHook,
>
  extends Native.PollableHookManager<
    DetourInterceptHook<TInner>,
    DetourInterceptHit<TInner>
  >
  implements
    Native.InterceptHookManager<
      DetourInterceptHook<TInner>,
      DetourInterceptHit<TInner>
    >
{
  public readonly inner: Native.HookManager<TInner>;
  public readonly pipePath: string;

  private readonly hooksById = new Map<number, DetourInterceptHook<TInner>>();
  private readonly threadHosts = new Map<
    number,
    {
      host: IndirectPipeCallHostAccessor;
      gate: LockableMiddlewareAccessor;
      activeHit?: DetourInterceptHit<TInner>;
    }
  >();
  private readonly sockets = new Set<net.Socket>();
  private readonly activeHitsBySocket = new Map<
    net.Socket,
    DetourInterceptHit<TInner>[]
  >();
  private readonly hitQueue: DetourInterceptHit<TInner>[] = [];
  private readonly waiters: Array<{
    resolve: () => void;
    reject: (err: Error) => void;
  }> = [];

  private server: net.Server | null = null;
  private hitBackend: RemoteMemoryAccessor | null = null;
  private tlsSlot: number | null = null;
  private tlsOwner: ICallableMemoryAccessor | null = null;
  private nextHookId = 1;
  private nextHitId = 1;
  private closed = false;

  constructor(
    inner: Native.HookManager<TInner>,
    options: DetourInterceptOptions = {},
  ) {
    super(inner.pid);
    this.inner = inner;
    const resolved = resolvePipeEndpoint(
      options.pipeName ??
        `exoproc_hooks_${inner.pid}_${process.pid}_${nextManagerSeq++}`,
    );
    this.pipePath = resolved.pipePath;
  }

  public async create(
    memory: IMemoryAccessor,
    target: Native.HookTarget,
  ): Promise<DetourInterceptHook<TInner>> {
    const innerHook = await this.inner.create(memory, target);
    const hookId = this.nextHookId++;
    const wrapper = new DetourInterceptHook<TInner>(
      this,
      memory,
      target,
      hookId,
      innerHook,
    );
    this.hooksById.set(hookId, wrapper);
    this.register(wrapper);
    return wrapper;
  }

  public async enable(
    memory: IMemoryAccessor,
    hook: DetourInterceptHook<TInner>,
  ): Promise<void> {
    if (this.closed) {
      throw new Error('DetourInterceptManager is closed');
    }
    const callable = memory as ICallableMemoryAccessor;
    if (typeof callable.call !== 'function') {
      throw new TypeError(
        'DetourInterceptManager requires a callable memory accessor (for TlsAlloc and thunk setup)',
      );
    }

    await this.ensureServer();
    const tlsSlot = await this.ensureTlsSlot(callable);

    if (!hook.bridgeHandle) {
      installKernel32ImportResolver(callable);
      const argTypes: CTypeOrString[] = Array.isArray(hook.target.args)
        ? [...hook.target.args]
        : [];
      const returns: CTypeOrString = hook.target.returns ?? 'ptr';
      const trampoline = getTrampolineAddress(hook.inner);

      const bridgeDef = createHookBridgeThunk({
        hookId: hook.hookId,
        trampoline,
        pipeName: this.pipePath,
        tlsSlot,
        argTypes,
        returns,
      });
      const registry = getThunkRegistry(callable);
      registry.rebindMemory(createAccessorMemoryAdapter(callable));
      hook.bridgeHandle = await registry.load(bridgeDef);
    }

    const bridgeFn = createCFunction(
      hook.bridgeHandle.address,
      [hook.target.returns ?? 'ptr', [...(hook.target.args ?? [])]],
      () => {
        throw new Error('Hook bridge thunk must only execute in target');
      },
      `hook_bridge_${hook.hookId}`,
    );

    await this.inner.enable(memory, hook.inner, bridgeFn);
    hook.enabled = true;
  }

  public async disable(
    memory: IMemoryAccessor,
    hook: DetourInterceptHook<TInner>,
  ): Promise<void> {
    if (!hook.enabled) return;
    await this.inner.disable(memory, hook.inner);
    hook.enabled = false;
  }

  public async destroy(
    memory: IMemoryAccessor,
    hook: DetourInterceptHook<TInner>,
  ): Promise<void> {
    if (!this.hooks.has(hook.address)) return;
    if (hook.enabled) await this.disable(memory, hook);
    await this.inner.destroy(memory, hook.inner);
    if (hook.bridgeHandle) {
      const callable = memory as ICallableMemoryAccessor;
      if (typeof callable.free === 'function') {
        getThunkRegistry(callable).rebindMemory(
          createAccessorMemoryAdapter(callable),
        );
      }
      await hook.bridgeHandle.release();
      hook.bridgeHandle = undefined;
    }
    this.hooksById.delete(hook.hookId);
    this.forget(hook.address);
  }

  /** Drains all currently queued hook hits without suspending target threads. */
  public async poll(): Promise<DetourInterceptHit<TInner>[]> {
    if (this.hitQueue.length === 0) return [];
    return this.hitQueue.splice(0, this.hitQueue.length);
  }

  /**
   * Event-driven serve loop: wakes immediately when a `HIT` arrives over the
   * NamedPipe (no polling delay). Stops with an error when `close()` is called.
   */
  public override async serve(
    onHit: (hit: DetourInterceptHit<TInner>) => Promise<void> | void,
    _intervalMs?: number,
  ): Promise<never> {
    for (;;) {
      while (this.hitQueue.length > 0) {
        const hit = this.hitQueue.shift()!;
        await onHit(hit);
      }
      if (this.closed) {
        throw new Error('DetourInterceptManager closed');
      }
      await this.waitForHit();
    }
  }

  /** Reads the captured raw 64-bit arguments from a hook hit (zero round-trip). */
  public async getOriginalArgs(
    hit: DetourInterceptHit<TInner>,
    count?: number,
  ): Promise<bigint[]> {
    return count === undefined ? [...hit.args] : hit.args.slice(0, count);
  }

  /**
   * Invokes the original hooked function (`trampoline`) on the **exact** hit
   * thread with optional modified arguments, returning the raw 64-bit result.
   */
  public async callOriginal(
    hit: DetourInterceptHit<TInner>,
    ...args: AddressLike[]
  ): Promise<bigint> {
    if (hit._resumed) {
      throw new Error(`Hook hit ${hit.id} has already been resumed`);
    }
    if (hit._pendingOrig) {
      throw new Error(
        `Hook hit ${hit.id} already has a callOriginal() in flight`,
      );
    }

    const argValues = args.map(normalizeArgValue);
    const payload = Buffer.alloc(
      HOOK_CALL_ORIG_HEADER_SIZE + argValues.length * 8,
    );
    payload.writeUInt8(HOOK_ACTION.CALL_ORIGINAL, 0);
    payload.writeUInt32LE(argValues.length, 4);
    for (let i = 0; i < argValues.length; i++) {
      payload.writeBigUInt64LE(
        argValues[i]!,
        HOOK_CALL_ORIG_HEADER_SIZE + i * 8,
      );
    }

    const frame = encodeFrame(FrameType.CALLBACK_RES, hit.id, payload);
    return await new Promise<bigint>((resolve, reject) => {
      hit._pendingOrig = { resolve, reject };
      hit._socket.write(frame, (err) => {
        if (err && hit._pendingOrig) {
          const pending = hit._pendingOrig;
          hit._pendingOrig = undefined;
          pending.reject(err);
        }
      });
    });
  }

  /**
   * Invokes an arbitrary function (`fnAddress`) on the **exact** hit thread
   * over the active NamedPipe RPC loop (`HOOK_ACTION.CALL`), with zero
   * `nthread` hijack overhead.
   */
  public async callOnHit(
    hit: DetourInterceptHit<TInner>,
    fnAddress: AddressLike | bigint,
    ...args: AddressLike[]
  ): Promise<bigint> {
    if (hit._resumed) {
      throw new Error(`Hook hit ${hit.id} has already been resumed`);
    }
    if (hit._pendingOrig) {
      throw new Error(
        `Hook hit ${hit.id} already has a call/callOriginal() in flight`,
      );
    }

    const fnAddr =
      typeof fnAddress === 'bigint'
        ? BigInt.asUintN(64, fnAddress)
        : BigInt.asUintN(64, BigInt(resolveAddress(fnAddress)));
    const argValues = args.map(normalizeArgValue);
    const payload = Buffer.alloc(HOOK_CALL_HEADER_SIZE + argValues.length * 8);
    payload.writeUInt8(HOOK_ACTION.CALL, 0);
    payload.writeUInt32LE(argValues.length, 4);
    payload.writeBigUInt64LE(fnAddr, 8);
    for (let i = 0; i < argValues.length; i++) {
      payload.writeBigUInt64LE(argValues[i]!, HOOK_CALL_HEADER_SIZE + i * 8);
    }

    const frame = encodeFrame(FrameType.CALLBACK_RES, hit.id, payload);
    return await new Promise<bigint>((resolve, reject) => {
      hit._pendingOrig = { resolve, reject };
      hit._socket.write(frame, (err) => {
        if (err && hit._pendingOrig) {
          const pending = hit._pendingOrig;
          hit._pendingOrig = undefined;
          pending.reject(err);
        }
      });
    });
  }

  /** Unblocks the hooked thread with `returnValue` (raw 64-bit GPR/XMM bits). */
  public async resume(
    hit: DetourInterceptHit<TInner>,
    returnValue: bigint = 0n,
  ): Promise<void> {
    if (hit._resumed) return;
    if (hit._pendingOrig) {
      throw new Error(
        `Cannot resume hit ${hit.id} while callOriginal() is in flight`,
      );
    }
    hit._resumed = true;
    const stack = this.activeHitsBySocket.get(hit._socket);
    if (stack) {
      const idx = stack.lastIndexOf(hit);
      if (idx !== -1) stack.splice(idx, 1);
      if (stack.length === 0) {
        this.activeHitsBySocket.delete(hit._socket);
      }
    }
    const entry = this.threadHosts.get(hit.threadId);
    if (entry) {
      const remaining =
        stack && stack.length > 0 ? stack[stack.length - 1] : undefined;
      if (remaining) {
        entry.activeHit = remaining;
      } else {
        entry.activeHit = undefined;
        entry.gate.lock(`thread ${hit.threadId} resumed`);
      }
    }

    const payload = Buffer.alloc(HOOK_RESUME_SIZE);
    payload.writeUInt8(HOOK_ACTION.RESUME, 0);
    payload.writeBigUInt64LE(BigInt.asUintN(64, returnValue), 8);

    const frame = encodeFrame(FrameType.CALLBACK_RES, hit.id, payload);
    await new Promise<void>((resolve, reject) => {
      hit._socket.write(frame, (err) => (err ? reject(err) : resolve()));
    });
  }

  /** Destroys all hooks, closes the NamedPipe server, and releases the TLS slot. */
  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    for (const waiter of this.waiters.splice(0, this.waiters.length)) {
      waiter.reject(new Error('DetourInterceptManager closed'));
    }

    await this.destroyAll();

    for (const sock of this.sockets) {
      sock.destroy();
    }
    this.sockets.clear();
    this.activeHitsBySocket.clear();

    if (this.server) {
      const server = this.server;
      this.server = null;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    for (const entry of this.threadHosts.values()) {
      entry.activeHit = undefined;
      entry.gate.lock('DetourInterceptManager closed');
      try {
        await entry.host.deinit();
      } catch {
        // target may have already exited
      }
    }
    this.threadHosts.clear();

    if (this.hitBackend) {
      this.hitBackend.close();
      this.hitBackend = null;
    }

    if (this.tlsSlot !== null && this.tlsOwner) {
      const slot = this.tlsSlot;
      const owner = this.tlsOwner;
      this.tlsSlot = null;
      this.tlsOwner = null;
      try {
        await owner.call(Kernel32Impl.TlsFree, slot);
      } catch {
        // target may have already exited
      }
    }
  }

  private waitForHit(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  private notifyWaiters(): void {
    if (this.waiters.length === 0) return;
    const list = this.waiters.splice(0, this.waiters.length);
    for (const w of list) w.resolve();
  }

  private async ensureTlsSlot(
    callable: ICallableMemoryAccessor,
  ): Promise<number> {
    if (this.tlsSlot !== null) return this.tlsSlot;
    const raw = await callable.call(Kernel32Impl.TlsAlloc);
    const slot = Number(raw) >>> 0;
    if (slot === TLS_OUT_OF_INDEXES) {
      throw new Error(
        'TlsAlloc() failed in target process (TLS_OUT_OF_INDEXES)',
      );
    }
    this.tlsSlot = slot;
    this.tlsOwner = callable;
    return slot;
  }

  private async ensureServer(): Promise<void> {
    if (this.server) return;
    const server = net.createServer((socket) => this.handleConnection(socket));
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.pipePath, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
  }

  private handleConnection(socket: net.Socket): void {
    this.sockets.add(socket);
    const decoder = new FrameDecoder();

    socket.on('data', (chunk: Buffer) => {
      let frames;
      try {
        frames = decoder.push(chunk);
      } catch {
        socket.destroy();
        return;
      }
      for (const frame of frames) {
        if (frame.type !== FrameType.CALLBACK_REQ) continue;
        this.handleCallbackFrame(socket, frame.payload);
      }
    });

    const cleanup = () => {
      this.sockets.delete(socket);
      const stack = this.activeHitsBySocket.get(socket);
      if (stack) {
        this.activeHitsBySocket.delete(socket);
        for (const active of stack) {
          const entry = this.threadHosts.get(active.threadId);
          if (entry && entry.activeHit === active) {
            entry.activeHit = undefined;
            entry.gate.lock(`thread ${active.threadId} pipe disconnected`);
          }
          if (active._pendingOrig) {
            const pending = active._pendingOrig;
            active._pendingOrig = undefined;
            pending.reject(new Error('Hook pipe disconnected'));
          }
        }
      }
    };
    socket.on('close', cleanup);
    socket.on('error', cleanup);
  }

  private handleCallbackFrame(socket: net.Socket, payload: Buffer): void {
    if (payload.length < HOOK_HIT_HEADER_SIZE) return;
    const subType = payload.readUInt8(0);

    if (subType === HOOK_SUBTYPE.HIT) {
      const hookId = payload.readUInt32LE(4);
      const tid = payload.readUInt32LE(8);
      const argCount = payload.readUInt32LE(12);
      const hook = this.hooksById.get(hookId);
      if (!hook) return;

      const args: bigint[] = [];
      for (let i = 0; i < argCount; i++) {
        const off = HOOK_HIT_HEADER_SIZE + i * 8;
        if (off + 8 > payload.length) break;
        args.push(payload.readBigUInt64LE(off));
      }

      if (!this.hitBackend) {
        this.hitBackend = new RemoteMemoryAccessor(this.pid);
      }
      let entry = this.threadHosts.get(tid);
      if (!entry) {
        const entryRef: {
          host: IndirectPipeCallHostAccessor;
          gate: LockableMiddlewareAccessor;
          activeHit?: DetourInterceptHit<TInner>;
        } = {} as {
          host: IndirectPipeCallHostAccessor;
          gate: LockableMiddlewareAccessor;
          activeHit?: DetourInterceptHit<TInner>;
        };
        const host = new IndirectPipeCallHostAccessor(this.hitBackend, {
          call: (fnAddr, callArgs) => {
            const current = entryRef.activeHit;
            if (!current) {
              throw new Error(`Thread ${tid} is not currently in a hook hit`);
            }
            return this.callOnHit(
              current,
              fnAddr,
              ...(callArgs as AddressLike[]),
            );
          },
        });
        entryRef.host = host;
        entryRef.gate = new LockableMiddlewareAccessor(host, {
          locked: true,
          reason: `thread ${tid} not in hook callback`,
        });
        entry = entryRef;
        this.threadHosts.set(tid, entry);
      }
      const hit: DetourInterceptHit<TInner> = {
        id: this.nextHitId++,
        threadId: tid,
        hook,
        args,
        memory: entry.gate,
        _socket: socket,
        _resumed: false,
      };
      entry.activeHit = hit;
      entry.gate.unlock();
      let stack = this.activeHitsBySocket.get(socket);
      if (!stack) {
        stack = [];
        this.activeHitsBySocket.set(socket, stack);
      }
      stack.push(hit);
      this.hitQueue.push(hit);
      this.notifyWaiters();
      return;
    }

    if (
      (subType === HOOK_SUBTYPE.ORIG_RESULT ||
        subType === HOOK_SUBTYPE.CALL_RESULT) &&
      payload.length >= 24
    ) {
      const stack = this.activeHitsBySocket.get(socket);
      const active = stack ? stack[stack.length - 1] : undefined;
      if (active?._pendingOrig) {
        const pending = active._pendingOrig;
        active._pendingOrig = undefined;
        pending.resolve(payload.readBigUInt64LE(16));
      }
    }
  }
}
