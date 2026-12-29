import net from 'node:net';
import {
  InittableMiddlewareAccessor,
  Kernel32Impl,
  RemoteMemoryAccessor,
  createCFunction,
  normalizeType,
  resolveAddress,
  type AddressLike,
  type CCallResult,
  type CFunction,
  type CTypeOrString,
  type ICallableMemoryAccessor,
  type IHostAccessor,
  type IMemoryAccessor,
} from 'bun-xffi';
import {
  FrameChannel,
  FrameType,
  generatePipeName,
  toWindowsPipePath,
  type ByteTransport,
  type WireFrame,
} from 'exoproc-utils';
import {
  HOOK_ACTION,
  HOOK_CALL_HEADER_SIZE,
  HOOK_RESUME_SIZE,
  HOOK_SUBTYPE,
  createPipeCallLoopThunk,
  getThunkRegistry,
  type ThunkHandle,
} from 'exoproc-thunks';

export type PipeCallLaunchMode = 'none' | 'direct' | 'create-thread';

export interface PipeCallAccessorOptions {
  /**
   * How the target-side call loop is managed during `init()`:
   * - `'direct'` (default): opens a NamedPipe server, injects
   *   `createPipeCallLoopThunk`, and enters it once via `backend.call()`.
   * - `'create-thread'`: same, but spawns a dedicated target thread via
   *   `CreateThread` so the hijacked thread can be released.
   * - `'none'`: opens the NamedPipe server only (no thunk injection, no thread
   *   launch) so an already-installed target bridge (e.g. `jshook`) can connect
   *   to `pipePath` lazily.
   */
  readonly launchMode?: PipeCallLaunchMode;
  /** Optional custom Windows NamedPipe name or `\\.\pipe\...` path. */
  readonly pipeName?: string;
  /** Maximum argument count supported per RPC call (default: `8`). */
  readonly maxArgs?: number;
  /** Timeout for initial connect and individual RPC frames in ms (default: `5000`). */
  readonly timeoutMs?: number;
}

export function normalizeCallArg(arg: unknown): bigint {
  if (arg === null || arg === undefined) return 0n;
  if (typeof arg === 'bigint') return BigInt.asUintN(64, arg);
  if (typeof arg === 'boolean') return arg ? 1n : 0n;
  if (typeof arg === 'number') {
    return BigInt.asUintN(64, BigInt(Math.trunc(arg)));
  }
  return BigInt.asUintN(64, BigInt(resolveAddress(arg)));
}

export function convertReturnValue(
  raw: bigint,
  returns?: CTypeOrString,
): CCallResult {
  const u64 = BigInt.asUintN(64, raw);
  const type = normalizeType(returns ?? 'ptr');
  switch (type) {
    case 'void':
      return undefined;
    case 'bool':
      return u64 !== 0n;
    case 'i8':
      return Number(BigInt.asIntN(8, u64));
    case 'u8':
      return Number(BigInt.asUintN(8, u64));
    case 'i16':
      return Number(BigInt.asIntN(16, u64));
    case 'u16':
      return Number(BigInt.asUintN(16, u64));
    case 'i32':
      return Number(BigInt.asIntN(32, u64));
    case 'u32':
      return Number(BigInt.asUintN(32, u64));
    case 'i64':
      return BigInt.asIntN(64, u64);
    case 'u64':
      return u64;
    case 'f32': {
      const buf = new ArrayBuffer(4);
      const dv = new DataView(buf);
      dv.setUint32(0, Number(BigInt.asUintN(32, u64)), true);
      return dv.getFloat32(0, true);
    }
    case 'f64': {
      const buf = new ArrayBuffer(8);
      const dv = new DataView(buf);
      dv.setBigUint64(0, u64, true);
      return dv.getFloat64(0, true);
    }
    default:
      return Number(u64);
  }
}

export function netSocketToTransport(socket: net.Socket): ByteTransport {
  const dataListeners = new Set<(chunk: Uint8Array) => void>();
  const closeListeners = new Set<(err?: Error) => void>();
  let closed = false;

  const notifyClose = (err?: Error) => {
    if (closed) return;
    closed = true;
    for (const cb of closeListeners) cb(err);
  };

  socket.on('data', (chunk: Buffer) => {
    for (const cb of dataListeners) cb(chunk);
  });
  socket.on('close', () => notifyClose());
  socket.on('error', (err) => notifyClose(err));

  return {
    send(data) {
      if (closed || socket.destroyed) {
        throw new Error('Socket transport is closed');
      }
      socket.write(data);
    },
    onData(cb) {
      dataListeners.add(cb);
      return () => dataListeners.delete(cb);
    },
    onClose(cb) {
      closeListeners.add(cb);
      return () => closeListeners.delete(cb);
    },
    close() {
      if (closed) return;
      closed = true;
      socket.destroy();
    },
  };
}

/**
 * Single owner of the Windows NamedPipe RPC server and `FrameChannel`.
 *
 * Controlled by `launchMode`:
 * - `'direct'` (default): injects `createPipeCallLoopThunk` and runs it via `backend.call()`.
 * - `'create-thread'`: injects `createPipeCallLoopThunk` and spawns a thread via `CreateThread`.
 * - `'none'`: only listens on `pipePath` so an external target bridge (e.g. `jshook`)
 *   can connect and exchange `CALLBACK_REQ` / `CALLBACK_RES` frames on the same pipe.
 */
export class PipeCallAccessor
  extends InittableMiddlewareAccessor
  implements ICallableMemoryAccessor
{
  public readonly launchMode: PipeCallLaunchMode;
  public readonly pipePath: string;
  public readonly maxArgs: number;
  public readonly timeoutMs: number;

  private readonly ownsBackend: boolean;
  private readonly frameListeners = new Set<(frame: WireFrame) => void>();
  private readonly disconnectListeners = new Set<() => void>();
  private server?: net.Server;
  private channel?: FrameChannel;
  private pendingResult?: {
    resolve: (value: bigint) => void;
    reject: (err: Error) => void;
  };
  private loopThunk?: ThunkHandle;
  private remoteThreadHandle?: bigint;
  private directThreadPromise?: Promise<CCallResult>;
  private requestQueue: Promise<unknown> = Promise.resolve();

  constructor(
    pidOrBackend: number | IMemoryAccessor,
    options: PipeCallAccessorOptions = {},
    root?: IHostAccessor,
  ) {
    const ownsBackend = typeof pidOrBackend === 'number';
    const backend: IMemoryAccessor = ownsBackend
      ? new RemoteMemoryAccessor(pidOrBackend)
      : pidOrBackend;
    super(backend as ICallableMemoryAccessor, root as IHostAccessor);

    this.ownsBackend = ownsBackend;
    this.launchMode = options.launchMode ?? 'direct';
    this.pipePath = toWindowsPipePath(
      options.pipeName ?? generatePipeName('exoproc_call'),
    );
    this.maxArgs = Math.max(8, options.maxArgs ?? 8);
    this.timeoutMs = options.timeoutMs ?? 5000;
  }

  /** Whether a target/client socket is currently connected on this pipe. */
  public get isConnected(): boolean {
    return this.channel !== undefined && !this.channel.isClosed;
  }

  /** Subscribes to unsolicited frames received over the active pipe connection. */
  public onFrame(listener: (frame: WireFrame) => void): () => void {
    this.frameListeners.add(listener);
    return () => this.frameListeners.delete(listener);
  }

  /** Subscribes to pipe disconnect events. */
  public onDisconnect(listener: () => void): () => void {
    this.disconnectListeners.add(listener);
    return () => this.disconnectListeners.delete(listener);
  }

  /** Sends a raw frame over the active pipe connection. */
  public sendFrame(type: number, payload: Uint8Array, reqId = 0): void {
    if (!this.channel || this.channel.isClosed) {
      throw new Error('PipeCallAccessor is not connected');
    }
    this.channel.send(type, payload, reqId);
  }

  /**
   * Sends a `CALLBACK_RES` action payload (`CALL` / `CALL_ORIGINAL`) and awaits
   * the target's `CALL_RESULT` / `ORIG_RESULT` 64-bit return value.
   */
  public sendAction(payload: Uint8Array, reqId = 0): Promise<bigint> {
    if (!this.channel || this.channel.isClosed) {
      return Promise.reject(new Error('PipeCallAccessor is not connected'));
    }
    if (this.pendingResult) {
      return Promise.reject(
        new Error('PipeCallAccessor already has an action in flight'),
      );
    }
    const channel = this.channel;
    return new Promise<bigint>((resolve, reject) => {
      this.pendingResult = { resolve, reject };
      try {
        channel.send(FrameType.CALLBACK_RES, payload, reqId);
      } catch (err) {
        this.pendingResult = undefined;
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  protected override async onInit(): Promise<void> {
    let resolveConn!: (socket: net.Socket) => void;
    let rejectConn!: (err: Error) => void;
    const connected = new Promise<net.Socket>((resolve, reject) => {
      resolveConn = resolve;
      rejectConn = reject;
    });

    let connResolved = false;
    const server = net.createServer((socket) => {
      this.attachSocket(socket);
      if (!connResolved) {
        connResolved = true;
        resolveConn(socket);
      }
    });
    this.server = server;

    let connTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(this.pipePath, () => {
          server.removeListener('error', reject);
          resolve();
        });
      });

      // In 'none' mode the listener stays open until the external bridge connects.
      if (this.launchMode === 'none') return;

      const callable = this.backend as unknown as ICallableMemoryAccessor;
      const registry = getThunkRegistry(callable);
      registry.useImportResolver((spec) => {
        if (!spec.startsWith('kernel32!')) return undefined;
        const name = spec.slice(
          'kernel32!'.length,
        ) as keyof typeof Kernel32Impl;
        const sym = Kernel32Impl[name] as { address?: number } | undefined;
        return sym?.address ? BigInt(sym.address) : undefined;
      });

      const loopDef = createPipeCallLoopThunk({
        pipeName: this.pipePath,
        maxArgs: this.maxArgs,
      });
      this.loopThunk = await registry.load(loopDef);

      if (this.launchMode === 'create-thread') {
        const hThread = BigInt(
          await callable.call(
            Kernel32Impl.CreateThread,
            0,
            0,
            Number(this.loopThunk.address),
            0,
            0,
            0,
          ),
        );
        if (hThread === 0n) {
          throw new Error('CreateThread failed for PipeCallAccessor');
        }
        this.remoteThreadHandle = hThread;
      } else {
        const loopFn = createCFunction(
          this.loopThunk.address,
          ['u64', []],
          () => {
            throw new Error('PipeCallLoop thunk must execute in target');
          },
          'pipe_call_loop',
        );
        this.directThreadPromise = callable.call(loopFn);
        this.directThreadPromise.catch((err) => {
          rejectConn(err instanceof Error ? err : new Error(String(err)));
        });
      }

      connTimer = setTimeout(() => {
        rejectConn(
          new Error(
            `PipeCallAccessor timed out waiting for target connect on ${this.pipePath}`,
          ),
        );
      }, this.timeoutMs);

      await connected;
      clearTimeout(connTimer);
      connTimer = undefined;
    } catch (err) {
      if (connTimer) clearTimeout(connTimer);
      await this.cleanupTransport();
      throw err;
    }
  }

  protected override async onDeinit(): Promise<void> {
    await this.closeLoop();
    this.close();
  }

  /** Closes the owned `RemoteMemoryAccessor` when constructed with a raw PID. */
  public override close(): void {
    if (this.ownsBackend && 'close' in this.backend) {
      (this.backend as unknown as RemoteMemoryAccessor).close();
    }
  }

  /**
   * Stops the NamedPipe server and releases loop resources. In `'direct'` /
   * `'create-thread'` modes, sends `RESUME (0x00)` first so the target loop exits.
   */
  public async closeLoop(): Promise<void> {
    if (this.launchMode !== 'none' && this.channel && !this.channel.isClosed) {
      const payload = Buffer.alloc(HOOK_RESUME_SIZE);
      payload.writeUInt8(HOOK_ACTION.RESUME, 0);
      payload.writeBigUInt64LE(0n, 8);
      try {
        this.channel.send(FrameType.CALLBACK_RES, payload, 1);
      } catch {
        // ignore write error on closing pipe
      }
    }

    if (this.directThreadPromise) {
      await Promise.race([
        this.directThreadPromise.catch(() => {}),
        Bun.sleep(2000),
      ]);
      this.directThreadPromise = undefined;
    }

    if (this.remoteThreadHandle) {
      const h = this.remoteThreadHandle;
      this.remoteThreadHandle = undefined;
      try {
        const callable = this.backend as unknown as ICallableMemoryAccessor;
        await callable.call(Kernel32Impl.WaitForSingleObject, h, 2000);
        await callable.call(Kernel32Impl.CloseHandle, h);
      } catch {
        // target may have already exited
      }
    }

    await this.cleanupTransport();
  }

  public async callRaw(
    fnAddress: AddressLike | bigint,
    ...args: unknown[]
  ): Promise<bigint> {
    if (
      this.launchMode !== 'none' &&
      !this.isInitialized &&
      !this.isInitializing
    ) {
      await this.init();
    }
    const channel = this.channel;
    if (!channel || channel.isClosed) {
      throw new Error('PipeCallAccessor is not connected');
    }

    const addr =
      typeof fnAddress === 'bigint'
        ? BigInt.asUintN(64, fnAddress)
        : BigInt.asUintN(64, BigInt(resolveAddress(fnAddress)));
    const vals = args.map(normalizeCallArg);
    if (this.launchMode !== 'none' && vals.length > this.maxArgs) {
      throw new RangeError(
        `PipeCallAccessor supports at most ${this.maxArgs} args, got ${vals.length}`,
      );
    }

    const payload = Buffer.alloc(HOOK_CALL_HEADER_SIZE + vals.length * 8);
    payload.writeUInt8(HOOK_ACTION.CALL, 0);
    payload.writeUInt32LE(vals.length, 4);
    payload.writeBigUInt64LE(addr, 8);
    for (let i = 0; i < vals.length; i++) {
      payload.writeBigUInt64LE(vals[i]!, HOOK_CALL_HEADER_SIZE + i * 8);
    }

    return await this.enqueue(async () => {
      if (this.launchMode === 'none') {
        return await this.sendAction(payload, 0);
      }
      const frame = await channel.request(FrameType.CALLBACK_RES, payload);
      if (
        frame.payload.length < 24 ||
        frame.payload.readUInt8(0) !== HOOK_SUBTYPE.CALL_RESULT
      ) {
        throw new Error(
          `Unexpected PipeCallAccessor response (${frame.payload.length} bytes)`,
        );
      }
      return frame.payload.readBigUInt64LE(16);
    });
  }

  public override async call(
    func: CFunction,
    ...args: unknown[]
  ): Promise<CCallResult> {
    const raw = await this.callRaw(func, ...args);
    return convertReturnValue(raw, func.returns);
  }

  private attachSocket(socket: net.Socket): void {
    if (this.channel) {
      this.channel.close();
    }
    const transport = netSocketToTransport(socket);
    const channel = new FrameChannel(transport, { timeoutMs: this.timeoutMs });
    this.channel = channel;

    channel.onFrame((frame) => {
      if (
        frame.type === FrameType.CALLBACK_REQ &&
        frame.payload.length >= 24 &&
        this.pendingResult
      ) {
        const subType = frame.payload.readUInt8(0);
        if (
          subType === HOOK_SUBTYPE.ORIG_RESULT ||
          subType === HOOK_SUBTYPE.CALL_RESULT
        ) {
          const pending = this.pendingResult;
          this.pendingResult = undefined;
          pending.resolve(frame.payload.readBigUInt64LE(16));
          return;
        }
      }
      for (const listener of this.frameListeners) {
        listener(frame);
      }
    });

    transport.onClose(() => {
      if (this.channel === channel) {
        this.channel = undefined;
      }
      this.rejectPending(new Error('Hook pipe disconnected'));
      for (const listener of this.disconnectListeners) {
        listener();
      }
    });
  }

  private rejectPending(err: Error): void {
    if (!this.pendingResult) return;
    const pending = this.pendingResult;
    this.pendingResult = undefined;
    pending.reject(err);
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.requestQueue.then(fn, fn);
    this.requestQueue = next.catch(() => {});
    return next;
  }

  private async cleanupTransport(): Promise<void> {
    this.rejectPending(new Error('PipeCallAccessor closed'));
    if (this.channel) {
      this.channel.close();
      this.channel = undefined;
    }
    if (this.server) {
      const srv = this.server;
      this.server = undefined;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    if (this.loopThunk) {
      const handle = this.loopThunk;
      this.loopThunk = undefined;
      try {
        await handle.release();
      } catch {
        // ignore release error after target exit
      }
    }
  }
}
