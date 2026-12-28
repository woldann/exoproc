import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

/**
 * Transport-agnostic 9-byte binary frame protocol shared by Named Pipes,
 * Unix Domain Sockets, TCP sockets, and x64 shellcode bridges:
 *
 * ```
 * [0..3] u32 LE  payload byte length
 * [4]    u8      frame type (see `FrameType`)
 * [5..8] u32 LE  request id (`0` for unsolicited events)
 * [9..]  bytes   raw binary, UTF-8 text, or JSON payload
 * ```
 */
export const FRAME_HEADER_SIZE = 9;
export const DEFAULT_PIPE_PREFIX = 'exoproc';
export const DEFAULT_MAX_FRAME_SIZE = 64 * 1024 * 1024;

export const FrameType = {
  HELLO: 0x01,
  HELLO_ACK: 0x02,
  RPC_REQ: 0x10,
  RPC_RES: 0x11,
  EVENT: 0x12,
  CALLBACK_REQ: 0x20,
  CALLBACK_RES: 0x21,
  RAW_REQ: 0x30,
  RAW_RES: 0x31,
  PING: 0xfe,
  PONG: 0xff,
} as const;

export type FrameTypeCode = (typeof FrameType)[keyof typeof FrameType];

export interface WireFrame {
  type: number;
  reqId: number;
  payload: Buffer;
}

export type TransportKind = 'pipe' | 'unix' | 'tcp';

export interface PipeEndpoint {
  transport: 'pipe';
  name: string;
  path: string;
}

export interface UnixEndpoint {
  transport: 'unix';
  name: string;
  path: string;
}

export interface TcpEndpoint {
  transport: 'tcp';
  host: string;
  port: number;
  address: string;
}

export type Endpoint = PipeEndpoint | UnixEndpoint | TcpEndpoint;

export function generatePipeName(prefix = DEFAULT_PIPE_PREFIX): string {
  const rand = Math.random().toString(36).slice(2, 8);
  const time = Date.now().toString(36).slice(-4);
  const cleanPrefix = prefix.replace(/[^a-zA-Z0-9_.-]/g, '_') || 'exoproc';
  return `${cleanPrefix}_${process.pid}_${time}_${rand}`;
}

export function toWindowsPipePath(nameOrPath: string): string {
  if (nameOrPath.startsWith('\\\\.\\pipe\\')) {
    return nameOrPath;
  }
  const clean = nameOrPath
    .replace(/^pipe:\/\//i, '')
    .replace(/^\/tmp\//, '')
    .replace(/\.sock$/, '')
    .replace(/[^a-zA-Z0-9_.-]/g, '_');
  return `\\\\.\\pipe\\${clean || DEFAULT_PIPE_PREFIX}`;
}

/**
 * Parses a transport endpoint string for Named Pipe, Unix socket, or TCP:
 * - `tcp://127.0.0.1:9000` or `tcp://[::1]:9000` -> `TcpEndpoint`
 * - `pipe://my_name` or `\\.\pipe\my_name`       -> `PipeEndpoint`
 * - `unix:///tmp/my.sock` or `/tmp/my.sock`      -> `UnixEndpoint`
 * - bare name or omitted                         -> platform default (`pipe` on win32, `unix` elsewhere)
 */
export function parseEndpoint(
  spec?: string,
  platform: NodeJS.Platform = process.platform,
): Endpoint {
  const raw = spec?.trim();

  if (raw && /^tcp:\/\//i.test(raw)) {
    const url = new URL(raw);
    const port = Number(url.port);
    if (!url.hostname || !Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error(
        `Invalid TCP endpoint "${raw}". Expected tcp://host:port.`,
      );
    }
    const host = url.hostname.replace(/^\[|\]$/g, '');
    return {
      transport: 'tcp',
      host,
      port,
      address: `${url.hostname}:${port}`,
    };
  }

  if (raw && /^pipe:\/\//i.test(raw)) {
    const name =
      raw.slice('pipe://'.length).replace(/[^a-zA-Z0-9_.-]/g, '_') ||
      DEFAULT_PIPE_PREFIX;
    return { transport: 'pipe', name, path: `\\\\.\\pipe\\${name}` };
  }

  if (raw && /^unix:\/\//i.test(raw)) {
    const path = raw.slice('unix://'.length);
    if (!path) {
      throw new Error(`Invalid Unix socket endpoint "${raw}".`);
    }
    const name = basename(path).replace(/\.sock$/, '') || DEFAULT_PIPE_PREFIX;
    return { transport: 'unix', name, path };
  }

  if (raw?.startsWith('\\\\.\\pipe\\')) {
    return {
      transport: 'pipe',
      name: raw.slice('\\\\.\\pipe\\'.length),
      path: raw,
    };
  }

  if (raw && (raw.startsWith('/') || raw.endsWith('.sock'))) {
    return {
      transport: 'unix',
      name: basename(raw).replace(/\.sock$/, ''),
      path: raw,
    };
  }

  const name = raw ? raw.replace(/[^a-zA-Z0-9_.-]/g, '_') : generatePipeName();
  if (platform === 'win32') {
    return { transport: 'pipe', name, path: `\\\\.\\pipe\\${name}` };
  }
  return { transport: 'unix', name, path: join(tmpdir(), `${name}.sock`) };
}

/**
 * Convenience helper for local Named Pipe / Unix socket callers.
 */
export function resolvePipeEndpoint(
  nameOrPath?: string,
  platform: NodeJS.Platform = process.platform,
): { name: string; pipePath: string } {
  const endpoint = parseEndpoint(nameOrPath, platform);
  if (endpoint.transport === 'tcp') {
    throw new Error(
      `Expected a pipe or Unix socket endpoint, got TCP "${endpoint.address}".`,
    );
  }
  return { name: endpoint.name, pipePath: endpoint.path };
}

export function encodeFrame(
  type: number,
  reqId: number,
  payload?: Uint8Array | string | Record<string, unknown> | null,
): Buffer {
  let body: Buffer;
  if (!payload) {
    body = Buffer.alloc(0);
  } else if (Buffer.isBuffer(payload)) {
    body = payload;
  } else if (payload instanceof Uint8Array) {
    body = Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  } else if (typeof payload === 'string') {
    body = Buffer.from(payload, 'utf8');
  } else {
    body = Buffer.from(JSON.stringify(payload), 'utf8');
  }

  const out = Buffer.allocUnsafe(FRAME_HEADER_SIZE + body.length);
  out.writeUInt32LE(body.length, 0);
  out.writeUInt8(type & 0xff, 4);
  out.writeUInt32LE(reqId >>> 0, 5);
  if (body.length > 0) {
    body.copy(out, FRAME_HEADER_SIZE);
  }
  return out;
}

export interface FrameDecoderOptions {
  /** Reject frames larger than this byte count to guard against corrupt streams. */
  maxFrameSize?: number;
}

/**
 * Streaming decoder for 9-byte binary frames across arbitrary chunk boundaries
 * (works identically on TCP streams, Named Pipes, and Unix domain sockets).
 */
export class FrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);
  private offset = 0;
  private readonly maxFrameSize: number;

  constructor(options: FrameDecoderOptions = {}) {
    this.maxFrameSize = options.maxFrameSize ?? DEFAULT_MAX_FRAME_SIZE;
  }

  public push(chunk: Buffer | Uint8Array): WireFrame[] {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (incoming.length === 0) return [];

    if (this.offset >= this.buffer.length) {
      this.buffer = incoming;
      this.offset = 0;
    } else {
      const unread = this.buffer.subarray(this.offset);
      this.buffer = Buffer.concat([unread, incoming]);
      this.offset = 0;
    }

    const frames: WireFrame[] = [];
    while (this.buffer.length - this.offset >= FRAME_HEADER_SIZE) {
      const length = this.buffer.readUInt32LE(this.offset);
      if (length > this.maxFrameSize) {
        this.reset();
        throw new Error(
          `Wire frame payload (${length} bytes) exceeds maxFrameSize (${this.maxFrameSize} bytes).`,
        );
      }
      if (this.buffer.length - this.offset < FRAME_HEADER_SIZE + length) {
        break;
      }
      const type = this.buffer.readUInt8(this.offset + 4);
      const reqId = this.buffer.readUInt32LE(this.offset + 5);
      const start = this.offset + FRAME_HEADER_SIZE;
      const payload = Buffer.from(this.buffer.subarray(start, start + length));
      this.offset = start + length;
      frames.push({ type, reqId, payload });
    }

    if (this.offset > 0 && this.offset === this.buffer.length) {
      this.buffer = Buffer.alloc(0);
      this.offset = 0;
    }

    return frames;
  }

  public reset(): void {
    this.buffer = Buffer.alloc(0);
    this.offset = 0;
  }
}
