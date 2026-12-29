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

/**
 * Low-level RPC transport implemented by a command loop already running inside
 * a target thread (e.g. `DetourInterceptManager` while a hook hit is parked).
 */
export interface PipeCallTransport {
  /** Invokes `fnAddress` with raw 64-bit GPR arguments on the waiting thread. */
  call(fnAddress: bigint, args: readonly bigint[]): Promise<bigint>;
}

export type PipeCallLaunchMode = 'none' | 'direct' | 'create-thread';

export interface PipeCallAccessorOptions {
  /**
   * How the target-side call loop is started during `init()`:
   * - `'none'` (default when `transport` is provided): loop is already running
   *   in the target (e.g. inside a `jshook` callback) — zero setup or injection.
   * - `'direct'` (default when no `transport` is provided): opens a NamedPipe
   *   and enters the loop once via `backend.call()` (zero `CreateThread`).
   * - `'create-thread'`: opens a NamedPipe and spawns a dedicated target thread
   *   via `CreateThread` so the hijacked thread can be released.
   */
  readonly launchMode?: PipeCallLaunchMode;
  /** Pre-connected `PipeCallTransport` (implies `launchMode: 'none'`). */
  readonly transport?: PipeCallTransport;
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
 * Unified NamedPipe RPC call accessor controlled by `launchMode`:
 * - `'direct'` (default) / `'create-thread'`: opens a NamedPipe server, injects
 *   `createPipeCallLoopThunk`, runs the target loop, and calls over `FrameChannel`.
 * - `'none'` (default when given a `PipeCallTransport`, e.g. `jshook`): uses the
 *   already-active target loop with zero setup or injection.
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
  private activeTransport?: PipeCallTransport;
  private server?: net.Server;
  private channel?: FrameChannel;
  private loopThunk?: ThunkHandle;
  private remoteThreadHandle?: bigint;
  private directThreadPromise?: Promise<CCallResult>;
  private requestQueue: Promise<unknown> = Promise.resolve();

  constructor(
    pidOrBackend: number | IMemoryAccessor,
    optionsOrTransport: PipeCallAccessorOptions | PipeCallTransport = {},
    root?: IHostAccessor,
  ) {
    const ownsBackend = typeof pidOrBackend === 'number';
    const backend: IMemoryAccessor = ownsBackend
      ? new RemoteMemoryAccessor(pidOrBackend)
      : pidOrBackend;
    super(backend as ICallableMemoryAccessor, root as IHostAccessor);

    this.ownsBackend = ownsBackend;
    const isDirectTransport = (
      v: PipeCallAccessorOptions | PipeCallTransport,
    ): v is PipeCallTransport => 'call' in v && typeof v.call === 'function';
    const options: PipeCallAccessorOptions = isDirectTransport(
      optionsOrTransport,
    )
      ? { launchMode: 'none', transport: optionsOrTransport }
      : optionsOrTransport;

    this.launchMode =
      options.launchMode ?? (options.transport ? 'none' : 'direct');
    if (options.transport) {
      this.activeTransport = options.transport;
    } else if (this.launchMode === 'none') {
      throw new Error(
        "PipeCallAccessor with launchMode: 'none' requires a PipeCallTransport.",
      );
    }

    this.pipePath = toWindowsPipePath(
      options.pipeName ?? generatePipeName('exoproc_call'),
    );
    this.maxArgs = Math.max(8, options.maxArgs ?? 8);
    this.timeoutMs = options.timeoutMs ?? 5000;
  }

  protected override async onInit(): Promise<void> {
    if (this.launchMode === 'none') return;

    const callable = this.backend as unknown as ICallableMemoryAccessor;
    let resolveConn!: (socket: net.Socket) => void;
    let rejectConn!: (err: Error) => void;
    const connected = new Promise<net.Socket>((resolve, reject) => {
      resolveConn = resolve;
      rejectConn = reject;
    });

    const server = net.createServer((socket) => resolveConn(socket));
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

      const socket = await connected;
      clearTimeout(connTimer);
      connTimer = undefined;

      const channel = new FrameChannel(netSocketToTransport(socket), {
        timeoutMs: this.timeoutMs,
      });
      this.channel = channel;
      this.activeTransport = {
        call: (fnAddr, args) =>
          this.enqueue(async () => {
            const payload = Buffer.alloc(
              HOOK_CALL_HEADER_SIZE + args.length * 8,
            );
            payload.writeUInt8(HOOK_ACTION.CALL, 0);
            payload.writeUInt32LE(args.length, 4);
            payload.writeBigUInt64LE(fnAddr, 8);
            for (let i = 0; i < args.length; i++) {
              payload.writeBigUInt64LE(args[i]!, HOOK_CALL_HEADER_SIZE + i * 8);
            }
            const frame = await channel.request(
              FrameType.CALLBACK_RES,
              payload,
            );
            if (
              frame.payload.length < 24 ||
              frame.payload.readUInt8(0) !== HOOK_SUBTYPE.CALL_RESULT
            ) {
              throw new Error(
                `Unexpected PipeCallAccessor response (${frame.payload.length} bytes)`,
              );
            }
            return frame.payload.readBigUInt64LE(16);
          }),
      };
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
   * Sends `RESUME (0x00)` to exit the target pipe call loop and releases loop
   * resources without deinitializing the underlying backend. No-op when `launchMode: 'none'`.
   */
  public async closeLoop(): Promise<void> {
    if (this.launchMode === 'none') return;

    if (this.channel && !this.channel.isClosed) {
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
    const transport = this.activeTransport;
    if (!transport) {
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
    return await transport.call(addr, vals);
  }

  public override async call(
    func: CFunction,
    ...args: unknown[]
  ): Promise<CCallResult> {
    const raw = await this.callRaw(func, ...args);
    return convertReturnValue(raw, func.returns);
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.requestQueue.then(fn, fn);
    this.requestQueue = next.catch(() => {});
    return next;
  }

  private async cleanupTransport(): Promise<void> {
    if (this.launchMode !== 'none') {
      this.activeTransport = undefined;
    }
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
