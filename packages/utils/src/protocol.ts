/**
 * Simple 9-byte binary frame protocol shared by Named Pipes, TCP sockets,
 * and minimal target-side code (x64 shellcode / C / Java):
 *
 * ```
 * [0..3] u32 LE  payload byte length
 * [4]    u8      frame type (`0x00..0x3F` core, `0x7F` error, `0x80..0xEF` plugin, `0xF0..0xFF` control)
 * [5..8] u32 LE  request id (`0` for unsolicited events)
 * [9..]  bytes   raw binary, UTF-8 text, or JSON payload
 * ```
 */
export const FRAME_HEADER_SIZE = 9;
export const DEFAULT_PIPE_PREFIX = 'exoproc';
export const DEFAULT_MAX_FRAME_SIZE = 64 * 1024 * 1024;
export const FRAME_TYPE_PLUGIN_MIN = 0x80;
export const FRAME_TYPE_PLUGIN_MAX = 0xef;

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
  ERROR: 0x7f,
  PING: 0xfe,
  PONG: 0xff,
} as const;

export type FrameTypeCode = (typeof FrameType)[keyof typeof FrameType];

export interface WireFrame {
  type: number;
  reqId: number;
  payload: Buffer;
}

export type TransportKind = 'pipe' | 'tcp';

export interface PipeEndpoint {
  transport: 'pipe';
  name: string;
  path: string;
}

export interface TcpEndpoint {
  transport: 'tcp';
  host: string;
  port: number;
  address: string;
}

export type Endpoint = PipeEndpoint | TcpEndpoint;

export interface ByteTransport {
  send(data: Uint8Array): void;
  onData(listener: (chunk: Uint8Array) => void): () => void;
  onClose(listener: (err?: Error) => void): () => void;
  close(): void;
}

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
    .replace(/[^a-zA-Z0-9_.-]/g, '_');
  return `\\\\.\\pipe\\${clean || DEFAULT_PIPE_PREFIX}`;
}

/**
 * Parses a transport endpoint string for Named Pipe or TCP:
 * - `tcp://127.0.0.1:9000` or `tcp://[::1]:9000` -> `TcpEndpoint`
 * - `pipe://my_name` or `\\.\pipe\my_name`       -> `PipeEndpoint`
 * - bare name or omitted                         -> `\\.\pipe\<name>`
 */
export function parseEndpoint(spec?: string): Endpoint {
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

  if (raw?.startsWith('\\\\.\\pipe\\')) {
    return {
      transport: 'pipe',
      name: raw.slice('\\\\.\\pipe\\'.length),
      path: raw,
    };
  }

  const name = raw ? raw.replace(/[^a-zA-Z0-9_.-]/g, '_') : generatePipeName();
  return { transport: 'pipe', name, path: `\\\\.\\pipe\\${name}` };
}

/** Convenience helper for local Windows Named Pipe callers. */
export function resolvePipeEndpoint(nameOrPath?: string): {
  name: string;
  pipePath: string;
} {
  const endpoint = parseEndpoint(nameOrPath);
  if (endpoint.transport === 'tcp') {
    throw new Error(
      `Expected a Named Pipe endpoint, got TCP "${endpoint.address}".`,
    );
  }
  return { name: endpoint.name, pipePath: endpoint.path };
}

export type FramePayload = Uint8Array | string | Record<string, unknown> | null;

export function encodeFrame(
  type: number,
  reqId: number,
  payload?: FramePayload,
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

export interface FrameChannelOptions extends FrameDecoderOptions {
  /** Default timeout in ms for `request()`. Defaults to `15000`. */
  timeoutMs?: number;
}

/**
 * Minimal multiplexed channel over any `ByteTransport` (Named Pipe, Unix
 * socket, or TCP) using the 9-byte `frame9` header. Plugins can use frame
 * types `0x80..0xEF` freely with raw binary or JSON payloads; `FrameType.ERROR`
 * automatically rejects the matching `request()`.
 */
export class FrameChannel {
  public readonly timeoutMs: number;

  private readonly transport: ByteTransport;
  private readonly decoder: FrameDecoder;
  private readonly listeners = new Set<(frame: WireFrame) => void>();
  private readonly pending = new Map<
    number,
    {
      resolve: (frame: WireFrame) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly unsubData: () => void;
  private readonly unsubClose: () => void;
  private nextReqId = 1;
  private closed = false;

  constructor(transport: ByteTransport, options: FrameChannelOptions = {}) {
    this.transport = transport;
    this.timeoutMs = options.timeoutMs ?? 15000;
    this.decoder = new FrameDecoder(options);

    this.unsubData = transport.onData((chunk) => {
      let frames: WireFrame[];
      try {
        frames = this.decoder.push(chunk);
      } catch (err) {
        this.failAll(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      for (const frame of frames) {
        const waiter =
          frame.reqId > 0 ? this.pending.get(frame.reqId) : undefined;
        if (waiter) {
          this.pending.delete(frame.reqId);
          clearTimeout(waiter.timer);
          if (frame.type === FrameType.ERROR) {
            waiter.reject(
              new Error(
                frame.payload.toString('utf8') || 'Remote protocol error',
              ),
            );
          } else {
            waiter.resolve(frame);
          }
          continue;
        }
        for (const listener of this.listeners) {
          listener(frame);
        }
      }
    });

    this.unsubClose = transport.onClose((err) => {
      this.closed = true;
      this.failAll(err ?? new Error('Frame channel closed.'));
    });
  }

  public get isClosed(): boolean {
    return this.closed;
  }

  public send(type: number, payload?: FramePayload, reqId = 0): void {
    if (this.closed) {
      throw new Error('Frame channel is closed.');
    }
    this.transport.send(encodeFrame(type, reqId, payload));
  }

  public request(
    type: number,
    payload?: FramePayload,
    timeoutMs = this.timeoutMs,
  ): Promise<WireFrame> {
    if (this.closed) {
      return Promise.reject(new Error('Frame channel is closed.'));
    }
    const reqId = this.nextReqId++;
    if (this.nextReqId > 0xffffffff) this.nextReqId = 1;

    return new Promise<WireFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(
          new Error(`Frame request ${reqId} timed out after ${timeoutMs}ms.`),
        );
      }, timeoutMs);
      this.pending.set(reqId, { resolve, reject, timer });
      try {
        this.transport.send(encodeFrame(type, reqId, payload));
      } catch (err) {
        this.pending.delete(reqId);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  public onFrame(listener: (frame: WireFrame) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubData();
    this.unsubClose();
    this.failAll(new Error('Frame channel closed.'));
    this.transport.close();
  }

  private failAll(err: Error): void {
    for (const [id, waiter] of this.pending.entries()) {
      this.pending.delete(id);
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
  }
}
