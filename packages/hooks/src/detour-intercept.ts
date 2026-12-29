import * as Native from 'bun-winapi';
import {
  createAccessorMemoryAdapter,
  createHookBridgeThunk,
  getThunkRegistry,
  HOOK_ACTION,
  HOOK_CALL_HEADER_SIZE,
  HOOK_CALL_ORIG_HEADER_SIZE,
  HOOK_FRAME_TYPE,
  HOOK_HIT_SIZE,
  HOOK_RESUME_SIZE,
  HOOK_SUBTYPE,
  type HookConcurrencyMode,
  type ThunkHandle,
} from 'exoproc-thunks';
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
import {
  IndirectPipeCallHostAccessor,
  LockableMiddlewareAccessor,
} from 'exoproc-accessors';

/**
 * Target-side shared RW block layout (64 bytes):
 * - `[0..7]`  : cached single pipe `HANDLE` (`0` until first hit)
 * - `[8..47]` : `RTL_CRITICAL_SECTION` (40 bytes on Win64, used when `concurrency === 'lock'`)
 */
const TARGET_STATE_SIZE = 64;
const CRITICAL_SECTION_OFFSET = 8n;

export interface DetourInterceptOptions {
  /** Optional custom pipe name forwarded to `PipeCallAccessor`. */
  pipeName?: string;
  /** Target-side concurrency mode (`'lock'` default, or `'single-thread'`). */
  concurrency?: HookConcurrencyMode;
}

/**
 * `nhook`-style handle wrapping any underlying `DetourHook` (e.g. `MinHook`).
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
  readonly argCount: number;
  readonly argsPtr: bigint;
  /** @internal */
  _cachedArgs?: bigint[];
  /** @internal */
  _inFlight?: boolean;
  /** @internal */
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
 * `PollableHookManager` + `InterceptHookManager` API on top of a single
 * persistent `IndirectPipeCallHostAccessor` (`PipeCallAccessor` owns the pipe).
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
  public readonly concurrency: HookConcurrencyMode;

  private readonly host: IndirectPipeCallHostAccessor;
  private readonly gate: LockableMiddlewareAccessor;
  private readonly hitBackend: RemoteMemoryAccessor;
  private readonly hooksById = new Map<number, DetourInterceptHook<TInner>>();
  private readonly activeHits: DetourInterceptHit<TInner>[] = [];
  private readonly hitQueue: DetourInterceptHit<TInner>[] = [];
  private readonly waiters: Array<{
    resolve: () => void;
    reject: (err: Error) => void;
  }> = [];

  private targetStateAddr: bigint | null = null;
  private stateOwner: ICallableMemoryAccessor | null = null;
  private criticalSectionInitialized = false;
  private nextHookId = 1;
  private nextHitId = 1;
  private closed = false;

  constructor(
    inner: Native.HookManager<TInner>,
    options: DetourInterceptOptions = {},
  ) {
    super(inner.pid);
    this.inner = inner;
    this.concurrency = options.concurrency ?? 'lock';

    this.hitBackend = new RemoteMemoryAccessor(inner.pid);
    this.host = new IndirectPipeCallHostAccessor(this.hitBackend, {
      launchMode: 'none',
      pipeName: options.pipeName,
    });
    this.gate = new LockableMiddlewareAccessor(this.host, {
      locked: true,
      reason: 'no hook callback currently active',
    });

    this.host.pipeCall.onFrame((frame) => {
      if (
        frame.type !== HOOK_FRAME_TYPE.CALLBACK_REQ ||
        frame.payload.length < HOOK_HIT_SIZE ||
        frame.payload.readUInt8(0) !== HOOK_SUBTYPE.HIT
      ) {
        return;
      }
      const hookId = frame.payload.readUInt32LE(4);
      const hook = this.hooksById.get(hookId);
      if (!hook) return;

      const hit: DetourInterceptHit<TInner> = {
        id: this.nextHitId++,
        threadId: frame.payload.readUInt32LE(8),
        hook,
        argCount: frame.payload.readUInt32LE(12),
        argsPtr: frame.payload.readBigUInt64LE(16),
        args: [],
        memory: this.gate,
        _resumed: false,
      };
      this.activeHits.push(hit);
      this.gate.unlock();
      this.hitQueue.push(hit);
      for (const w of this.waiters.splice(0, this.waiters.length)) {
        w.resolve();
      }
    });

    this.host.pipeCall.onDisconnect(() => {
      this.activeHits.length = 0;
      this.gate.lock('hook pipe disconnected');
    });
  }

  /** Pipe path owned by the underlying `PipeCallAccessor`. */
  public get pipePath(): string {
    return this.host.pipeCall.pipePath;
  }

  /** Single persistent host accessor shared across all hook callbacks. */
  public get memory(): IMemoryAccessor {
    return this.gate;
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
        'DetourInterceptManager requires a callable memory accessor',
      );
    }

    await this.host.pipeCall.init();
    const { handleSlotAddr, criticalSectionAddr } =
      await this.ensureTargetState(callable);

    if (!hook.bridgeHandle) {
      installKernel32ImportResolver(callable);
      const argTypes: CTypeOrString[] = Array.isArray(hook.target.args)
        ? [...hook.target.args]
        : [];
      const returns: CTypeOrString = hook.target.returns ?? 'ptr';
      const bridgeDef = createHookBridgeThunk({
        hookId: hook.hookId,
        trampoline: getTrampolineAddress(hook.inner),
        pipeName: this.pipePath,
        handleSlotAddr,
        concurrency: this.concurrency,
        criticalSectionAddr,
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

  public async poll(): Promise<DetourInterceptHit<TInner>[]> {
    if (this.hitQueue.length === 0) return [];
    return this.hitQueue.splice(0, this.hitQueue.length);
  }

  public override async serve(
    onHit: (hit: DetourInterceptHit<TInner>) => Promise<void> | void,
    _intervalMs?: number,
  ): Promise<never> {
    for (;;) {
      while (this.hitQueue.length > 0) {
        await onHit(this.hitQueue.shift()!);
      }
      if (this.closed) {
        throw new Error('DetourInterceptManager closed');
      }
      await new Promise<void>((resolve, reject) => {
        this.waiters.push({ resolve, reject });
      });
    }
  }

  /** Lazily reads original 64-bit arguments from the target stack (`hit.argsPtr`). */
  public async getOriginalArgs(
    hit: DetourInterceptHit<TInner>,
    count?: number,
  ): Promise<bigint[]> {
    if (hit._cachedArgs === undefined) {
      if (hit.argCount === 0 || hit.argsPtr === 0n) {
        hit._cachedArgs = [];
      } else {
        const raw = await hit.memory.read(hit.argsPtr, hit.argCount * 8);
        const loaded: bigint[] = new Array(hit.argCount);
        for (let i = 0; i < hit.argCount; i++) {
          loaded[i] = raw.readBigUInt64LE(i * 8);
        }
        hit._cachedArgs = loaded;
        hit.args.push(...loaded);
      }
    }
    return count === undefined
      ? [...hit._cachedArgs]
      : hit._cachedArgs.slice(0, count);
  }

  public async callOriginal(
    hit: DetourInterceptHit<TInner>,
    ...args: AddressLike[]
  ): Promise<bigint> {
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
    return await this.runHitAction(hit, payload);
  }

  public async callOnHit(
    hit: DetourInterceptHit<TInner>,
    fnAddress: AddressLike | bigint,
    ...args: AddressLike[]
  ): Promise<bigint> {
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
    return await this.runHitAction(hit, payload);
  }

  public async resume(
    hit: DetourInterceptHit<TInner>,
    returnValue: bigint = 0n,
  ): Promise<void> {
    if (hit._resumed) return;
    if (hit._inFlight) {
      throw new Error(
        `Cannot resume hit ${hit.id} while callOriginal() is in flight`,
      );
    }
    hit._resumed = true;
    const idx = this.activeHits.lastIndexOf(hit);
    if (idx !== -1) this.activeHits.splice(idx, 1);
    if (this.activeHits.length === 0) {
      this.gate.lock(`thread ${hit.threadId} resumed`);
    }

    const payload = Buffer.alloc(HOOK_RESUME_SIZE);
    payload.writeUInt8(HOOK_ACTION.RESUME, 0);
    payload.writeBigUInt64LE(BigInt.asUintN(64, returnValue), 8);
    this.host.pipeCall.sendFrame(HOOK_FRAME_TYPE.CALLBACK_RES, payload, hit.id);
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    for (const waiter of this.waiters.splice(0, this.waiters.length)) {
      waiter.reject(new Error('DetourInterceptManager closed'));
    }

    await this.destroyAll();
    this.activeHits.length = 0;
    this.gate.lock('DetourInterceptManager closed');

    try {
      await this.host.deinit();
    } catch {
      // target may have already exited
    }
    this.hitBackend.close();

    if (this.targetStateAddr !== null && this.stateOwner) {
      const stateAddr = this.targetStateAddr;
      const owner = this.stateOwner;
      const deleteCs = this.criticalSectionInitialized;
      this.targetStateAddr = null;
      this.stateOwner = null;
      this.criticalSectionInitialized = false;

      try {
        const hPipe = (await owner.read(stateAddr, 8)).readBigUInt64LE(0);
        if (hPipe !== 0n) {
          await owner.call(Kernel32Impl.CloseHandle, hPipe);
        }
        if (deleteCs) {
          await owner.call(
            Kernel32Impl.DeleteCriticalSection,
            stateAddr + CRITICAL_SECTION_OFFSET,
          );
        }
        await owner.free(stateAddr);
      } catch {
        // target may have already exited
      }
    }
  }

  private async runHitAction(
    hit: DetourInterceptHit<TInner>,
    payload: Buffer,
  ): Promise<bigint> {
    if (hit._resumed) {
      throw new Error(`Hook hit ${hit.id} has already been resumed`);
    }
    if (hit._inFlight) {
      throw new Error(
        `Hook hit ${hit.id} already has a call/callOriginal() in flight`,
      );
    }
    hit._inFlight = true;
    try {
      return await this.host.pipeCall.sendAction(payload, hit.id);
    } finally {
      hit._inFlight = false;
    }
  }

  private async ensureTargetState(
    callable: ICallableMemoryAccessor,
  ): Promise<{ handleSlotAddr: bigint; criticalSectionAddr?: bigint }> {
    if (this.targetStateAddr !== null) {
      return {
        handleSlotAddr: this.targetStateAddr,
        criticalSectionAddr:
          this.concurrency === 'lock'
            ? this.targetStateAddr + CRITICAL_SECTION_OFFSET
            : undefined,
      };
    }
    const stateAddr = BigInt(
      resolveAddress(await callable.alloc(TARGET_STATE_SIZE)),
    );
    try {
      await callable.write(stateAddr, Buffer.alloc(TARGET_STATE_SIZE));
      let csAddr: bigint | undefined;
      if (this.concurrency === 'lock') {
        csAddr = stateAddr + CRITICAL_SECTION_OFFSET;
        await callable.call(Kernel32Impl.InitializeCriticalSection, csAddr);
        this.criticalSectionInitialized = true;
      }
      this.targetStateAddr = stateAddr;
      this.stateOwner = callable;
      return { handleSlotAddr: stateAddr, criticalSectionAddr: csAddr };
    } catch (err) {
      await callable.free(stateAddr).catch(() => {});
      throw err;
    }
  }
}
