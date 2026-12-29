import net from 'node:net';
import {
  InittableMiddlewareAccessor,
  Kernel32Impl,
  cmachinecode,
  createCFunction,
  resolveAddress,
  type AddressLike,
  type CCallResult,
  type CFunction,
  type ICallableMemoryAccessor,
  type IHostAccessor,
} from 'bun-xffi';
import { FrameChannel, FrameType } from 'exoproc-utils';
import {
  convertReturnValue,
  netSocketToTransport,
  normalizeCallArg,
} from './pipe-call-accessor.js';

export type SocketCallLaunchMode = 'direct' | 'create-thread';

export interface SocketCallLoopAccessorOptions {
  /** Bind host for the TCP loopback server (defaults to `'127.0.0.1'`). */
  readonly host?: string;
  /** TCP port (`0` lets the OS pick an ephemeral free port). */
  readonly port?: number;
  /** Maximum argument count supported per RPC call (default: `8`). */
  readonly maxArgs?: number;
  /** Timeout for initial connect and individual RPC frames in ms (default: `5000`). */
  readonly timeoutMs?: number;
  /**
   * How the target thread enters the TCP call loop during `onInit()`:
   * - `'direct'` (default): invokes the loop via `backend.call()` once.
   * - `'create-thread'`: spawns a dedicated target thread via `CreateThread`.
   */
  readonly launchMode?: SocketCallLaunchMode;
}

const OP_EXIT = 0;
const OP_CALL = 1;
const REQ_HEADER_SIZE = 12; // [u8 op][u8 argc][u16 pad][u64 fnAddr]

const CFG_STRINGS = [
  'ws2_32.dll',
  'WSAStartup',
  'socket',
  'connect',
  'setsockopt',
  'send',
  'recv',
  'closesocket',
] as const;

function buildConfigBuffer(
  loadLibAddr: bigint,
  getProcAddr: bigint,
  ipv4Net: number,
  portNet: number,
): Buffer {
  const headerSize = 24 + CFG_STRINGS.length * 4;
  const parts: Buffer[] = [];
  const offsets: number[] = [];
  let cursor = headerSize;
  for (const name of CFG_STRINGS) {
    offsets.push(cursor);
    const b = Buffer.from(`${name}\0`, 'ascii');
    parts.push(b);
    cursor += b.length;
  }
  const buf = Buffer.alloc(cursor);
  buf.writeBigUInt64LE(loadLibAddr, 0);
  buf.writeBigUInt64LE(getProcAddr, 8);
  buf.writeUInt32LE(ipv4Net, 16);
  buf.writeUInt16LE(portNet, 20);
  for (let i = 0; i < offsets.length; i++) {
    buf.writeUInt32LE(offsets[i]!, 24 + i * 4);
  }
  let pos = headerSize;
  for (const p of parts) {
    p.copy(buf, pos);
    pos += p.length;
  }
  return buf;
}

function ipToNetworkU32(host: string): number {
  const parts = host.split('.').map((p) => Number(p) & 0xff);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) {
    throw new Error(
      `SocketCallLoopAccessor requires an IPv4 address, got "${host}".`,
    );
  }
  return (
    (parts[0]! | (parts[1]! << 8) | (parts[2]! << 16) | (parts[3]! << 24)) >>> 0
  );
}

function portToNetworkU16(port: number): number {
  return ((port & 0xff) << 8) | ((port >> 8) & 0xff);
}

function buildTcpCallLoopSource(): string {
  return `
    typedef unsigned char u8;
    typedef unsigned short u16;
    typedef unsigned int u32;
    typedef unsigned long long u64;
    typedef u64 (*LoadLibFn)(const char*);
    typedef u64 (*GetProcFn)(u64, const char*);
    typedef int (*WsaStartupFn)(u16, void*);
    typedef u64 (*SocketFn)(int, int, int);
    typedef int (*ConnectFn)(u64, const void*, int);
    typedef int (*SetSockOptFn)(u64, int, int, const void*, int);
    typedef int (*SendFn)(u64, const void*, int, int);
    typedef int (*RecvFn)(u64, void*, int, int);
    typedef int (*CloseSockFn)(u64);
    typedef u64 (*CallFn)(u64, u64, u64, u64, u64, u64, u64, u64);

    u8* cfg = (u8*)arg0;
    LoadLibFn loadLib = (LoadLibFn)(*(u64*)(cfg + 0));
    GetProcFn getProc = (GetProcFn)(*(u64*)(cfg + 8));
    u32 ipv4 = *(u32*)(cfg + 16);
    u16 port = *(u16*)(cfg + 20);
    u32* off = (u32*)(cfg + 24);

    u64 ws2 = loadLib((const char*)(cfg + off[0]));
    if (!ws2) return 1ULL;

    WsaStartupFn wsaStartup = (WsaStartupFn)getProc(ws2, (const char*)(cfg + off[1]));
    SocketFn sockFn = (SocketFn)getProc(ws2, (const char*)(cfg + off[2]));
    ConnectFn connectFn = (ConnectFn)getProc(ws2, (const char*)(cfg + off[3]));
    SetSockOptFn setOptFn = (SetSockOptFn)getProc(ws2, (const char*)(cfg + off[4]));
    SendFn sendFn = (SendFn)getProc(ws2, (const char*)(cfg + off[5]));
    RecvFn recvFn = (RecvFn)getProc(ws2, (const char*)(cfg + off[6]));
    CloseSockFn closeFn = (CloseSockFn)getProc(ws2, (const char*)(cfg + off[7]));

    u8 wsa[512];
    wsaStartup(0x0202, wsa);

    u64 s = sockFn(2, 1, 6);
    if (s == ~0ULL) return 2ULL;

    u8 addr[16];
    *(u64*)(addr + 0) = 0ULL;
    *(u64*)(addr + 8) = 0ULL;
    *(u16*)(addr + 0) = 2;
    *(u16*)(addr + 2) = port;
    *(u32*)(addr + 4) = ipv4;

    if (connectFn(s, addr, 16) != 0) {
      closeFn(s);
      return 3ULL;
    }

    int nodelay = 1;
    setOptFn(s, 6, 1, &nodelay, 4);

    u8 hdr[9];
    u8 buf[160];
    u8 out[17];

    while (1) {
      int got = 0;
      while (got < 9) {
        int r = recvFn(s, hdr + got, 9 - got, 0);
        if (r <= 0) { closeFn(s); return 0ULL; }
        got += r;
      }

      u32 len = *(u32*)(hdr + 0);
      u32 reqId = *(u32*)(hdr + 5);
      if (len > 160) { closeFn(s); return 4ULL; }

      got = 0;
      while (got < (int)len) {
        int r = recvFn(s, buf + got, (int)len - got, 0);
        if (r <= 0) { closeFn(s); return 0ULL; }
        got += r;
      }

      if (buf[0] == 0) {
        *(u32*)(out + 0) = 8;
        out[4] = ${FrameType.RAW_RES};
        *(u32*)(out + 5) = reqId;
        *(u64*)(out + 9) = 0ULL;
        int sent = 0;
        while (sent < 17) {
          int w = sendFn(s, out + sent, 17 - sent, 0);
          if (w <= 0) break;
          sent += w;
        }
        break;
      }

      u64 fnAddr = *(u64*)(buf + 4);
      u64* ap = (u64*)(buf + 12);
      CallFn target = (CallFn)fnAddr;
      u64 res = target(ap[0], ap[1], ap[2], ap[3], ap[4], ap[5], ap[6], ap[7]);

      *(u32*)(out + 0) = 8;
      out[4] = ${FrameType.RAW_RES};
      *(u32*)(out + 5) = reqId;
      *(u64*)(out + 9) = res;

      int sent = 0;
      while (sent < 17) {
        int w = sendFn(s, out + sent, 17 - sent, 0);
        if (w <= 0) { closeFn(s); return 0ULL; }
        sent += w;
      }
    }

    closeFn(s);
    return 0ULL;
  `;
}

/**
 * Persistent TCP loopback RPC call accessor built on `FrameChannel` and the
 * 9-byte `frame9` protocol (`127.0.0.1:0` + `TCP_NODELAY`).
 */
export class SocketCallLoopAccessor
  extends InittableMiddlewareAccessor
  implements ICallableMemoryAccessor
{
  public readonly host: string;
  public readonly maxArgs: number;
  public readonly timeoutMs: number;
  public readonly launchMode: SocketCallLaunchMode;
  public port: number;

  private server?: net.Server;
  private channel?: FrameChannel;
  private loopCodeAddr?: AddressLike;
  private cfgAddr?: AddressLike;
  private remoteThreadHandle?: bigint;
  private directThreadPromise?: Promise<CCallResult>;
  private requestQueue: Promise<unknown> = Promise.resolve();

  constructor(
    backend: ICallableMemoryAccessor,
    options: SocketCallLoopAccessorOptions = {},
    root?: IHostAccessor,
  ) {
    super(backend, root as IHostAccessor);
    this.host = options.host ?? '127.0.0.1';
    this.port = options.port ?? 0;
    this.maxArgs = Math.min(8, Math.max(1, options.maxArgs ?? 8));
    this.timeoutMs = options.timeoutMs ?? 5000;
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

    const server = net.createServer((socket) => {
      socket.setNoDelay(true);
      resolveConn(socket);
    });
    this.server = server;

    let connTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(this.port, this.host, () => {
          server.removeListener('error', reject);
          resolve();
        });
      });
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        throw new Error('Failed to resolve bound TCP address');
      }
      this.port = addr.port;

      const cfgBuf = buildConfigBuffer(
        BigInt(resolveAddress(Kernel32Impl.LoadLibraryA)),
        BigInt(resolveAddress(Kernel32Impl.GetProcAddress)),
        ipToNetworkU32(this.host),
        portToNetworkU16(this.port),
      );
      this.cfgAddr = await callable.alloc(cfgBuf.length, null, 0x04);
      await callable.write(this.cfgAddr, cfgBuf);

      const loopSc = cmachinecode({
        source: buildTcpCallLoopSource(),
        args: ['ptr'],
        returns: 'u64',
      });
      this.loopCodeAddr = await callable.machineCode(loopSc);

      if (this.launchMode === 'create-thread') {
        const hThread = BigInt(
          await callable.call(
            Kernel32Impl.CreateThread,
            0,
            0,
            resolveAddress(this.loopCodeAddr),
            resolveAddress(this.cfgAddr),
            0,
            0,
          ),
        );
        if (hThread === 0n) {
          throw new Error('CreateThread failed for SocketCallLoopAccessor');
        }
        this.remoteThreadHandle = hThread;
      } else {
        const loopFn = createCFunction(
          resolveAddress(this.loopCodeAddr),
          ['u64', ['ptr']],
          () => {
            throw new Error('SocketCallLoop must execute in target');
          },
          'tcp_call_loop',
        );
        this.directThreadPromise = callable.call(loopFn, this.cfgAddr);
        this.directThreadPromise.catch((err) => {
          rejectConn(err instanceof Error ? err : new Error(String(err)));
        });
      }

      connTimer = setTimeout(() => {
        rejectConn(
          new Error(
            `SocketCallLoopAccessor timed out waiting for connect on tcp://${this.host}:${this.port}`,
          ),
        );
      }, this.timeoutMs);

      const socket = await connected;
      clearTimeout(connTimer);
      connTimer = undefined;
      this.channel = new FrameChannel(netSocketToTransport(socket), {
        timeoutMs: this.timeoutMs,
      });
    } catch (err) {
      if (connTimer) clearTimeout(connTimer);
      await this.cleanupTransport();
      throw err;
    }
  }

  protected override async onDeinit(): Promise<void> {
    await this.closeLoop();
  }

  public async closeLoop(): Promise<void> {
    if (this.channel && !this.channel.isClosed) {
      const exitPayload = Buffer.alloc(REQ_HEADER_SIZE);
      exitPayload.writeUInt8(OP_EXIT, 0);
      await this.channel
        .request(FrameType.RAW_REQ, exitPayload, 1000)
        .catch(() => {});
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
    if (!this.isInitialized && !this.isInitializing) {
      await this.init();
    }
    const addr =
      typeof fnAddress === 'bigint'
        ? BigInt.asUintN(64, fnAddress)
        : BigInt.asUintN(64, BigInt(resolveAddress(fnAddress)));
    const vals = args.map(normalizeCallArg);
    if (vals.length > this.maxArgs) {
      throw new RangeError(
        `SocketCallLoopAccessor supports at most ${this.maxArgs} args, got ${vals.length}`,
      );
    }

    const next = this.requestQueue.then(async () => {
      if (!this.channel || this.channel.isClosed) {
        throw new Error('SocketCallLoopAccessor is not connected');
      }
      const payload = Buffer.alloc(REQ_HEADER_SIZE + 8 * 8);
      payload.writeUInt8(OP_CALL, 0);
      payload.writeUInt8(vals.length, 1);
      payload.writeBigUInt64LE(addr, 4);
      for (let i = 0; i < vals.length; i++) {
        payload.writeBigUInt64LE(vals[i]!, REQ_HEADER_SIZE + i * 8);
      }
      const res = await this.channel.request(FrameType.RAW_REQ, payload);
      if (res.payload.length < 8) {
        throw new Error(
          `Unexpected SocketCallLoop response (${res.payload.length} bytes)`,
        );
      }
      return res.payload.readBigUInt64LE(0);
    });
    this.requestQueue = next.catch(() => {});
    return await next;
  }

  public override async call(
    func: CFunction,
    ...args: unknown[]
  ): Promise<CCallResult> {
    const raw = await this.callRaw(func, ...args);
    return convertReturnValue(raw, func.returns);
  }

  private async cleanupTransport(): Promise<void> {
    if (this.channel) {
      this.channel.close();
      this.channel = undefined;
    }
    if (this.server) {
      const srv = this.server;
      this.server = undefined;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    const callable = this.backend as unknown as ICallableMemoryAccessor;
    if (this.cfgAddr) {
      const addr = this.cfgAddr;
      this.cfgAddr = undefined;
      try {
        await callable.free(addr);
      } catch {
        // ignore free error after target exit
      }
    }
    if (this.loopCodeAddr) {
      const addr = this.loopCodeAddr;
      this.loopCodeAddr = undefined;
      try {
        await callable.free(addr);
      } catch {
        // ignore free error after target exit
      }
    }
  }
}
