import net from 'node:net';
import {
  InittableMiddlewareAccessor,
  Kernel32Impl,
  createCFunction,
  resolveAddress,
  type AddressLike,
  type CCallResult,
  type CFunction,
  type ICallableMemoryAccessor,
  type IHostAccessor,
  type ISyncCallableMemoryAccessor,
} from 'bun-xffi';
import {
  FrameDecoder,
  FrameType,
  encodeFrame,
  generatePipeName,
  toWindowsPipePath,
  type IpcFrame,
} from 'exoproc-ipc';
import {
  HOOK_ACTION,
  HOOK_CALL_HEADER_SIZE,
  HOOK_RESUME_SIZE,
  HOOK_SUBTYPE,
  createPipeCallLoopThunk,
  getThunkRegistry,
  type ThunkHandle,
} from 'exoproc-thunks';

export type PipeCallLaunchMode = 'direct' | 'create-thread';

export interface PipeCallLoopAccessorOptions {
  /** Optional custom Windows NamedPipe name or `\\.\pipe\...` path. */
  readonly pipeName?: string;
  /** Maximum argument count supported per RPC call (default: `8`). */
  readonly maxArgs?: number;
  /** Timeout for initial connect and individual RPC frames in ms (default: `5000`). */
  readonly timeoutMs?: number;
  /**
   * How the target thread enters the pipe call loop during `onInit()`:
   * - `'direct'` (default): invokes the loop directly via `backend.call()`
   *   (zero `CreateThread`; e.g. `NThread` enters once and stays in the pipe).
   * - `'create-thread'`: spawns a dedicated target thread via `CreateThread`
   *   (keeps the hijacked/UI thread completely unparked).
   */
  readonly launchMode?: PipeCallLaunchMode;
}

const DEFAULT_TIMEOUT_MS = 5000;

function normalizeArg(arg: unknown): bigint {
  if (arg === null || arg === undefined) return 0n;
  if (typeof arg === 'bigint') return BigInt.asUintN(64, arg);
  if (typeof arg === 'boolean') return arg ? 1n : 0n;
  if (typeof arg === 'number')
    return BigInt.asUintN(64, BigInt(Math.trunc(arg)));
  return BigInt.asUintN(64, BigInt(resolveAddress(arg)));
}

/**
 * Persistent NamedPipe RPC call accessor powered by `createPipeCallLoopThunk`.
 *
 * Uses `backend.call()` **exactly once** during `init()` to enter the
 * `HOOK_ACTION.CALL (0x02)` / `HOOK_ACTION.RESUME (0x00)` loop, then executes
 * every subsequent `call()` directly over the NamedPipe with zero per-call
 * `SuspendThread` / `SetThreadContext` / `GetThreadContext` overhead.
 *
 * Sending `RESUME (0x00)` in `deinit()` exits the loop cleanly so the target
 * thread returns to its original execution flow.
 */
export class PipeCallLoopAccessor
  extends InittableMiddlewareAccessor
  implements ICallableMemoryAccessor
{
  public readonly pipePath: string;
  public readonly maxArgs: number;
  public readonly timeoutMs: number;
  public readonly launchMode: PipeCallLaunchMode;

  private server?: net.Server;
  private socket?: net.Socket;
  private decoder = new FrameDecoder();
  private pending = new Map<
    number,
    {
      resolve: (frame: IpcFrame) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private nextReqId = 1;
  private loopHandle?: ThunkHandle;
  private remoteThreadHandle?: bigint;
  private directThreadPromise?: Promise<CCallResult>;
  private requestQueue: Promise<unknown> = Promise.resolve();

  constructor(
    backend: ICallableMemoryAccessor,
    options: PipeCallLoopAccessorOptions = {},
    root?: IHostAccessor,
  ) {
    super(
      backend as unknown as ISyncCallableMemoryAccessor,
      root as IHostAccessor,
    );
    this.pipePath = toWindowsPipePath(
      options.pipeName ?? generatePipeName('exoproc_call'),
    );
    this.maxArgs = Math.max(8, options.maxArgs ?? 8);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.launchMode = options.launchMode ?? 'direct';
  }

  protected override async onInit(): Promise<void> {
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
      this.loopHandle = await registry.load(loopDef);

      if (this.launchMode === 'create-thread') {
        const hThread = BigInt(
          await callable.call(
            Kernel32Impl.CreateThread,
            0,
            0,
            Number(this.loopHandle.address),
            0,
            0,
            0,
          ),
        );
        if (hThread === 0n) {
          throw new Error('CreateThread failed for PipeCallLoopAccessor');
        }
        this.remoteThreadHandle = hThread;
      } else {
        const loopFn = createCFunction(
          this.loopHandle.address,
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
            `PipeCallLoopAccessor timed out waiting for target connect on ${this.pipePath}`,
          ),
        );
      }, this.timeoutMs);

      const socket = await connected;
      clearTimeout(connTimer);
      connTimer = undefined;
      this.attachSocket(socket);
    } catch (err) {
      if (connTimer) clearTimeout(connTimer);
      await this.cleanupTransport();
      throw err;
    }
  }

  protected override onInitSync(): void {
    throw new Error(
      'PipeCallLoopAccessor requires async init() (NamedPipe server setup)',
    );
  }

  protected override async onDeinit(): Promise<void> {
    await this.closeLoop();
  }

  /**
   * Sends `RESUME (0x00)` to exit the pipe call loop and releases the loop
   * thunk handle **without** deinitializing the underlying backend (e.g.
   * returning control cleanly to `NThread`).
   */
  public async closeLoop(): Promise<void> {
    if (this.socket && !this.socket.destroyed) {
      const payload = Buffer.alloc(HOOK_RESUME_SIZE);
      payload.writeUInt8(HOOK_ACTION.RESUME, 0);
      payload.writeBigUInt64LE(0n, 8);
      const frame = encodeFrame(
        FrameType.CALLBACK_RES,
        this.nextReqId++,
        payload,
      );
      await new Promise<void>((resolve) => {
        this.socket!.write(frame, () => resolve());
      }).catch(() => {});
    }

    if (this.directThreadPromise) {
      await Promise.race([
        this.directThreadPromise.catch(() => {}),
        new Promise((r) => setTimeout(r, 2000)),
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
    if (!this.isInitialized && !this.isInitializing) {
      await this.init();
    }
    const addr =
      typeof fnAddress === 'bigint'
        ? BigInt.asUintN(64, fnAddress)
        : BigInt.asUintN(64, BigInt(resolveAddress(fnAddress)));
    const vals = args.map(normalizeArg);
    if (vals.length > this.maxArgs) {
      throw new RangeError(
        `PipeCallLoopAccessor supports at most ${this.maxArgs} args, got ${vals.length}`,
      );
    }

    const payload = Buffer.alloc(HOOK_CALL_HEADER_SIZE + vals.length * 8);
    payload.writeUInt8(HOOK_ACTION.CALL, 0);
    payload.writeUInt32LE(vals.length, 4);
    payload.writeBigUInt64LE(addr, 8);
    for (let i = 0; i < vals.length; i++) {
      payload.writeBigUInt64LE(vals[i]!, HOOK_CALL_HEADER_SIZE + i * 8);
    }

    const frame = await this.sendRequest(payload);
    if (
      frame.payload.length < 24 ||
      frame.payload.readUInt8(0) !== HOOK_SUBTYPE.CALL_RESULT
    ) {
      throw new Error(
        `Unexpected PipeCallLoop response (${frame.payload.length} bytes)`,
      );
    }
    return frame.payload.readBigUInt64LE(16);
  }

  public override async call(
    func: CFunction,
    ...args: unknown[]
  ): Promise<CCallResult> {
    return await this.callRaw(func, ...args);
  }

  private attachSocket(socket: net.Socket): void {
    this.socket = socket;
    this.decoder = new FrameDecoder();

    socket.on('data', (chunk: Buffer) => {
      let frames: IpcFrame[];
      try {
        frames = this.decoder.push(chunk);
      } catch (err) {
        this.rejectAllPending(
          err instanceof Error ? err : new Error(String(err)),
        );
        socket.destroy();
        return;
      }
      for (const frame of frames) {
        if (frame.type !== FrameType.CALLBACK_REQ) continue;
        const entry = this.pending.get(frame.reqId);
        if (!entry) continue;
        this.pending.delete(frame.reqId);
        clearTimeout(entry.timer);
        entry.resolve(frame);
      }
    });

    const onDisconnect = () => {
      this.rejectAllPending(new Error('PipeCallLoop disconnected'));
    };
    socket.on('close', onDisconnect);
    socket.on('error', onDisconnect);
  }

  private sendRequest(payload: Buffer): Promise<IpcFrame> {
    const run = async (): Promise<IpcFrame> => {
      const socket = this.socket;
      if (!socket || socket.destroyed) {
        throw new Error('PipeCallLoopAccessor is not connected');
      }
      const reqId = this.nextReqId++;
      const frame = encodeFrame(FrameType.CALLBACK_RES, reqId, payload);

      return await new Promise<IpcFrame>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(reqId);
          reject(
            new Error(
              `PipeCallLoopAccessor RPC ${reqId} timed out after ${this.timeoutMs}ms`,
            ),
          );
        }, this.timeoutMs);
        this.pending.set(reqId, { resolve, reject, timer });
        socket.write(frame, (err) => {
          if (!err) return;
          const entry = this.pending.get(reqId);
          if (!entry) return;
          this.pending.delete(reqId);
          clearTimeout(entry.timer);
          entry.reject(err);
        });
      });
    };

    const next = this.requestQueue.then(run, run);
    this.requestQueue = next.catch(() => {});
    return next;
  }

  private rejectAllPending(err: Error): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  private async cleanupTransport(): Promise<void> {
    this.rejectAllPending(new Error('PipeCallLoopAccessor closed'));
    if (this.socket) {
      this.socket.destroy();
      this.socket = undefined;
    }
    if (this.server) {
      const srv = this.server;
      this.server = undefined;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    if (this.loopHandle) {
      const handle = this.loopHandle;
      this.loopHandle = undefined;
      try {
        await handle.release();
      } catch {
        // ignore release error after target exit
      }
    }
  }
}
