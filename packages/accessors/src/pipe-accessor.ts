import net from 'node:net';
import {
  InittableMiddlewareAccessor,
  Kernel32Impl,
  MemoryFreeType,
  MemoryProtection,
  MemoryState,
  createCFunction,
  resolveAddress,
  type AddressLike,
  type CCallResult,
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
  PIPE_DEFAULT_PAYLOAD_CAP,
  PIPE_OP,
  createPipeBridgeThunk,
  getThunkRegistry,
  type ThunkHandle,
} from 'bun-thunks';

export type PipeBridgeLaunchMode = 'auto' | 'create-thread' | 'direct';

export interface PipeMemoryAccessorOptions {
  /** Optional custom Windows NamedPipe name or `\\.\pipe\...` path. */
  readonly pipeName?: string;
  /** Maximum payload size per pipe frame in bytes (default: `4096`). */
  readonly payloadCap?: number;
  /** Timeout for initial connect and individual RPC frames in ms (default: `5000`). */
  readonly timeoutMs?: number;
  /**
   * How the bridge loop thread is started inside the target process:
   * - `'auto'` (default): uses `direct` on `RemoteCallableMemoryAccessor`,
   *   and target-side `CreateThread` on `NThread` / other backends so a
   *   hijacked thread never blocks on the loop.
   * - `'create-thread'`: always spawns the loop via target-side `CreateThread`.
   * - `'direct'`: invokes the entry point directly via `backend.call()`.
   */
  readonly launchMode?: PipeBridgeLaunchMode;
}

const DEFAULT_TIMEOUT_MS = 5000;
const WRITE_HEADER_OVERHEAD = 13; // [u8 op=2][u64 addr][u32 size]
const INFINITE_WAIT_MS = 0xffffffff;

/**
 * High-speed NamedPipe memory accessor powered by `bun-thunks`
 * (`createPipeBridgeThunk`) and `exoproc-ipc`'s 9-byte framing protocol.
 *
 * Bootstraps the shared bridge (`io:exact` + `mem:copy_bytes` + `pipe_bridge`)
 * into the target process **once** during `init()`, then routes `read`, `write`
 * (auto-chunked), `alloc`, and `free` straight over `\\.\pipe\...` with zero
 * per-op thread hijacking or `CreateRemoteThread` overhead.
 */
export class PipeMemoryAccessor extends InittableMiddlewareAccessor {
  public readonly pipePath: string;
  public readonly payloadCap: number;
  public readonly timeoutMs: number;
  private readonly launchMode: PipeBridgeLaunchMode;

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
  private bridgeHandle?: ThunkHandle;
  private remoteThreadHandle?: bigint;
  private directThreadPromise?: Promise<CCallResult>;
  private requestQueue: Promise<unknown> = Promise.resolve();

  constructor(
    backend: ICallableMemoryAccessor,
    options: PipeMemoryAccessorOptions = {},
    root?: IHostAccessor,
  ) {
    super(
      backend as unknown as ISyncCallableMemoryAccessor,
      root as IHostAccessor,
    );
    this.pipePath = toWindowsPipePath(
      options.pipeName ?? generatePipeName('exoproc_mem'),
    );
    this.payloadCap = options.payloadCap ?? PIPE_DEFAULT_PAYLOAD_CAP;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.launchMode = options.launchMode ?? 'auto';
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

      const bridgeDef = createPipeBridgeThunk({
        pipeName: this.pipePath,
        payloadCap: this.payloadCap,
      });
      this.bridgeHandle = await registry.load(bridgeDef);

      const useCreateThread =
        this.launchMode === 'create-thread' ||
        (this.launchMode === 'auto' &&
          this.backend.constructor.name !== 'RemoteCallableMemoryAccessor');

      const bridge = this.bridgeHandle;
      if (!bridge) throw new Error('PipeMemoryAccessor bridge not initialized');
      if (useCreateThread) {
        const hThread = BigInt(
          await callable.call(
            Kernel32Impl.CreateThread,
            0,
            0,
            Number(bridge.address),
            0,
            0,
            0,
          ),
        );
        if (hThread === 0n) {
          throw new Error(
            `CreateThread failed while launching PipeMemoryAccessor bridge on ${this.pipePath}`,
          );
        }
        this.remoteThreadHandle = hThread;
      } else {
        const entryFn = createCFunction(Number(bridge.address), ['u32', []]);
        this.directThreadPromise = callable.call(entryFn);
      }

      connTimer = setTimeout(() => {
        rejectConn(
          new Error(
            `Timed out after ${this.timeoutMs}ms waiting for target to connect to ${this.pipePath}`,
          ),
        );
      }, this.timeoutMs);

      const socket = await connected;
      clearTimeout(connTimer);
      connTimer = undefined;
      this.attachSocket(socket);
    } catch (err) {
      if (connTimer) clearTimeout(connTimer);
      await this.cleanupResources(false);
      throw err;
    }
  }

  protected override onInitSync(): void {
    throw new Error(
      'PipeMemoryAccessor requires async initialization (await accessor.init()).',
    );
  }

  protected override async onDeinit(): Promise<void> {
    await this.cleanupResources(true);
  }

  protected override onDeinitSync(): void {
    throw new Error(
      'PipeMemoryAccessor requires async teardown (await accessor.deinit()).',
    );
  }

  /** Sends a protocol `PING` frame and waits for `PONG`. */
  public async ping(): Promise<boolean> {
    await this.init();
    const res = await this.sendFrame(FrameType.PING);
    return res.type === FrameType.PONG;
  }

  /** Queries the target process ID directly from inside the bridge thread. */
  public async getRemotePid(): Promise<number> {
    await this.init();
    const res = await this.sendFrame(
      FrameType.RAW_REQ,
      Buffer.from([PIPE_OP.PING_INFO]),
    );
    if (res.type !== FrameType.RAW_RES || res.payload.length < 4) {
      throw new Error('Invalid OP_PING_INFO response from PipeMemoryAccessor');
    }
    return res.payload.readUInt32LE(0);
  }

  protected override async readAfterInit(
    address: AddressLike,
    size: number,
    offset = 0,
  ): Promise<Buffer> {
    if (size <= 0) return Buffer.alloc(0);
    const startAddr = BigInt(resolveAddress(address)) + BigInt(offset);
    const out = Buffer.allocUnsafe(size);
    const req = Buffer.allocUnsafe(13);
    req.writeUInt8(PIPE_OP.READ_MEM, 0);

    let done = 0;
    while (done < size) {
      const chunk = Math.min(size - done, this.payloadCap);
      req.writeBigUInt64LE(startAddr + BigInt(done), 1);
      req.writeUInt32LE(chunk, 9);
      const res = await this.sendFrame(FrameType.RAW_REQ, req);
      if (res.type !== FrameType.RAW_RES || res.payload.length !== chunk) {
        throw new Error(
          `OP_READ_MEM failed at 0x${(startAddr + BigInt(done)).toString(16)} (expected ${chunk}B, got ${res.payload.length}B)`,
        );
      }
      res.payload.copy(out, done);
      done += chunk;
    }
    return out;
  }

  protected override async writeAfterInit(
    address: AddressLike,
    data: Uint8Array | Buffer | ArrayBuffer | number[],
    offset = 0,
  ): Promise<number> {
    const buf = Buffer.isBuffer(data)
      ? data
      : data instanceof Uint8Array
        ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
        : data instanceof ArrayBuffer
          ? Buffer.from(data)
          : Buffer.from(data);
    if (buf.length === 0) return 0;

    const maxChunk = Math.max(1, this.payloadCap - WRITE_HEADER_OVERHEAD);
    const startAddr = BigInt(resolveAddress(address)) + BigInt(offset);
    let done = 0;

    while (done < buf.length) {
      const chunk = Math.min(buf.length - done, maxChunk);
      const req = Buffer.allocUnsafe(WRITE_HEADER_OVERHEAD + chunk);
      req.writeUInt8(PIPE_OP.WRITE_MEM, 0);
      req.writeBigUInt64LE(startAddr + BigInt(done), 1);
      req.writeUInt32LE(chunk, 9);
      buf.copy(req, WRITE_HEADER_OVERHEAD, done, done + chunk);

      const res = await this.sendFrame(FrameType.RAW_REQ, req);
      if (res.type !== FrameType.RAW_RES) {
        throw new Error(
          `OP_WRITE_MEM failed at 0x${(startAddr + BigInt(done)).toString(16)}`,
        );
      }
      done += chunk;
    }
    return done;
  }

  protected override async allocAfterInit(
    size: number,
    address: AddressLike | null = null,
    protection: MemoryProtection = MemoryProtection.READWRITE,
    allocationType: number = MemoryState.COMMIT | MemoryState.RESERVE,
  ): Promise<AddressLike> {
    const requestedAddr =
      address === null || address === undefined
        ? 0n
        : BigInt(resolveAddress(address));
    const defaultAllocType = MemoryState.COMMIT | MemoryState.RESERVE;
    if (requestedAddr !== 0n || allocationType !== defaultAllocType) {
      return super.allocAfterInit(size, address, protection, allocationType);
    }

    const req = Buffer.allocUnsafe(9);
    req.writeUInt8(PIPE_OP.ALLOC, 0);
    req.writeUInt32LE(size >>> 0, 1);
    req.writeUInt32LE(protection >>> 0, 5);
    const res = await this.sendFrame(FrameType.RAW_REQ, req);
    if (res.type !== FrameType.RAW_RES || res.payload.length < 8) {
      throw new Error('OP_ALLOC failed over PipeMemoryAccessor');
    }
    const addr = res.payload.readBigUInt64LE(0);
    if (addr === 0n) {
      throw new Error(`Remote VirtualAlloc(${size}) returned NULL`);
    }
    return addr;
  }

  protected override async freeAfterInit(
    address: AddressLike,
    size = 0,
    freeType: MemoryFreeType = MemoryFreeType.RELEASE,
  ): Promise<boolean> {
    if (size !== 0 || freeType !== MemoryFreeType.RELEASE) {
      return super.freeAfterInit(address, size, freeType);
    }
    const req = Buffer.allocUnsafe(9);
    req.writeUInt8(PIPE_OP.FREE, 0);
    req.writeBigUInt64LE(BigInt(resolveAddress(address)), 1);
    const res = await this.sendFrame(FrameType.RAW_REQ, req);
    if (res.type !== FrameType.RAW_RES || res.payload.length < 1) {
      return false;
    }
    return res.payload.readUInt8(0) !== 0;
  }

  private attachSocket(socket: net.Socket): void {
    this.socket = socket;
    this.decoder.reset();
    socket.on('data', (chunk) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      for (const frame of this.decoder.push(buf)) {
        const entry = this.pending.get(frame.reqId);
        if (!entry) continue;
        this.pending.delete(frame.reqId);
        clearTimeout(entry.timer);
        entry.resolve(frame);
      }
    });
    const failAll = (err: Error) => {
      for (const [id, entry] of this.pending) {
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.reject(err);
      }
    };
    socket.on('error', (err) => failAll(err));
    socket.on('close', () =>
      failAll(
        new Error(`PipeMemoryAccessor connection closed (${this.pipePath})`),
      ),
    );
  }

  private sendFrame(
    type: number,
    payload?: Uint8Array | Buffer | null,
  ): Promise<IpcFrame> {
    const run = async (): Promise<IpcFrame> => {
      const socket = this.socket;
      if (!socket || socket.destroyed) {
        throw new Error(
          `PipeMemoryAccessor is not connected (${this.pipePath})`,
        );
      }
      const reqId = this.nextReqId++ >>> 0;
      const encoded = encodeFrame(type, reqId, payload);

      return await new Promise<IpcFrame>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(reqId);
          reject(
            new Error(
              `PipeMemoryAccessor RPC timeout after ${this.timeoutMs}ms (type=0x${type.toString(16)}, reqId=${reqId})`,
            ),
          );
        }, this.timeoutMs);

        this.pending.set(reqId, { resolve, reject, timer });
        socket.write(encoded, (err) => {
          if (err) {
            this.pending.delete(reqId);
            clearTimeout(timer);
            reject(err);
          }
        });
      });
    };

    // Serialize RPCs over the single-threaded bridge loop.
    const next = this.requestQueue.then(run, run);
    this.requestQueue = next.catch(() => {});
    return next;
  }

  private async cleanupResources(graceful: boolean): Promise<void> {
    if (graceful && this.socket && !this.socket.destroyed) {
      await this.sendFrame(
        FrameType.RAW_REQ,
        Buffer.from([PIPE_OP.EXIT]),
      ).catch(() => {});
    }

    if (this.directThreadPromise) {
      await this.directThreadPromise.catch(() => {});
      this.directThreadPromise = undefined;
    }

    if (this.remoteThreadHandle !== undefined) {
      const callable = this.backend as unknown as ICallableMemoryAccessor;
      const hThread = this.remoteThreadHandle;
      this.remoteThreadHandle = undefined;
      if (graceful) {
        await callable
          .call(
            Kernel32Impl.WaitForSingleObject,
            Number(hThread),
            INFINITE_WAIT_MS,
          )
          .catch(() => {});
      }
      await callable
        .call(Kernel32Impl.CloseHandle, Number(hThread))
        .catch(() => {});
    }

    if (this.socket) {
      this.socket.destroy();
      this.socket = undefined;
    }
    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = undefined;
    }
    if (this.bridgeHandle) {
      const handle = this.bridgeHandle;
      this.bridgeHandle = undefined;
      await handle.release().catch(() => {});
    }
  }
}
