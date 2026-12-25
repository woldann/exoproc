import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { IpcClientFilter, IpcClientInfo } from './protocol.js';
import type {
  IpcCallbackHandler,
  IpcCallbackPayload,
  IpcCallbackResult,
  IpcRequestOptions,
  IpcServerOptions,
} from './server.js';

const STATE_IDLE = 0;
const STATE_PENDING = 1;
const STATE_DONE_OK = 2;
const STATE_DONE_ERR = 3;
const STATE_CALLBACK = 4;
const HEADER_BYTES = 32;
const CB_BUFFER_BYTES = 262144; // 256 KB dedicated callback handoff buffer
const DEFAULT_BUFFER_BYTES = 8 * 1024 * 1024; // 8 MB shared RPC response buffer

export interface SyncIpcHostOptions extends IpcServerOptions {
  /** SharedArrayBuffer capacity in bytes for synchronous RPC payloads (default: 8MB). */
  bufferBytes?: number;
}

function resolveSyncIpcWorkerUrl(): string {
  const ext = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
  try {
    const siblingUrl = new URL(`./sync-ipc-worker${ext}`, import.meta.url);
    if (
      siblingUrl.protocol === 'file:' &&
      existsSync(fileURLToPath(siblingUrl))
    ) {
      return siblingUrl.href;
    }
  } catch {}

  const fallbacks = [
    join(process.cwd(), 'packages', 'ipc', 'dist', 'sync-ipc-worker.js'),
    join(process.cwd(), 'packages', 'ipc', 'src', 'sync-ipc-worker.ts'),
  ];
  for (const candidate of fallbacks) {
    if (existsSync(candidate)) {
      return pathToFileURL(candidate).href;
    }
  }
  return new URL(`./sync-ipc-worker${ext}`, import.meta.url).href;
}

/**
 * Worker-backed IPC server that supports **100% synchronous RPC calls** (`requestSync`)
 * from the main JS thread via `SharedArrayBuffer` + `Atomics.wait`, while still allowing
 * standard async `request(...)` and `waitForClient(...)`.
 *
 * Works identically across Linux/macOS Unix Domain Sockets (`/tmp/exoproc-mc.sock`)
 * and Windows Named Pipes (`\\.\pipe\exoproc_*`).
 */
export class SyncIpcHost {
  public pipePath: string;
  public name: string;
  public readonly timeoutMs: number;

  private readonly worker: Worker;
  private readonly sab: SharedArrayBuffer;
  private readonly header: Int32Array;
  private readonly cbBuf: Uint8Array;
  private readonly dataBuf: Uint8Array;
  private readonly decoder = new TextDecoder();
  private readonly callbackHandlers = new Set<IpcCallbackHandler>();
  private readonly pendingAsync = new Map<
    number,
    { resolve: (v: any) => void; reject: (err: Error) => void }
  >();
  private nextMsgId = 1;
  private closed = false;
  private readonly readyPromise: Promise<void>;

  constructor(options: SyncIpcHostOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 15000;
    this.pipePath = options.pipePath ?? '';
    this.name = options.name ?? '';

    const totalBytes =
      HEADER_BYTES +
      CB_BUFFER_BYTES +
      (options.bufferBytes ?? DEFAULT_BUFFER_BYTES);
    this.sab = new SharedArrayBuffer(totalBytes);
    this.header = new Int32Array(this.sab, 0, HEADER_BYTES / 4);
    this.cbBuf = new Uint8Array(this.sab, HEADER_BYTES, CB_BUFFER_BYTES);
    this.dataBuf = new Uint8Array(this.sab, HEADER_BYTES + CB_BUFFER_BYTES);
    Atomics.store(this.header, 0, STATE_IDLE);

    this.worker = new Worker(resolveSyncIpcWorkerUrl());

    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.worker.onmessage = (event: MessageEvent) => {
        const msg = event.data as any;
        if (!msg) return;
        if (msg.type === 'ready') {
          this.pipePath = msg.pipePath;
          this.name = msg.name;
          if (this.pendingAsync.size === 0) {
            (this.worker as any).unref?.();
          }
          resolve();
          return;
        }
        if (msg.type === 'init_error') {
          (this.worker as any).unref?.();
          reject(new Error(msg.error || 'SyncIpcHost worker failed to start'));
          return;
        }
        if (msg.type === 'callback_req') {
          void this.runCallbackAsync(msg.payload, msg.clientId).then((res) => {
            if (!this.closed) {
              this.worker.postMessage({
                type: 'callback_reply',
                cbReqId: msg.cbReqId,
                result: res,
              });
            }
          });
          return;
        }
        if (msg.type === 'reply') {
          const entry = this.pendingAsync.get(msg.id);
          if (!entry) return;
          this.pendingAsync.delete(msg.id);
          if (this.pendingAsync.size === 0) {
            (this.worker as any).unref?.();
          }
          if (msg.ok) entry.resolve(msg.result);
          else
            entry.reject(new Error(msg.error || 'SyncIpcHost request failed'));
        }
      };
      this.worker.onerror = (err: any) => {
        (this.worker as any).unref?.();
        reject(new Error(err?.message ?? 'SyncIpcHost worker crashed'));
      };
    });

    this.worker.postMessage({
      type: 'init',
      pipePath: options.pipePath,
      name: options.name,
      timeoutMs: this.timeoutMs,
      sab: this.sab,
    });
  }

  public static async create(
    options: SyncIpcHostOptions = {},
  ): Promise<SyncIpcHost> {
    const host = new SyncIpcHost(options);
    await host.start();
    return host;
  }

  public async start(): Promise<string> {
    await this.readyPromise;
    return this.pipePath;
  }

  private sendAsync(payload: Record<string, any>): Promise<any> {
    if (this.closed) {
      return Promise.reject(new Error('SyncIpcHost is closed'));
    }
    const id = this.nextMsgId++;
    (this.worker as any).ref?.();
    return new Promise((resolve, reject) => {
      this.pendingAsync.set(id, { resolve, reject });
      this.worker.postMessage({ ...payload, id });
    });
  }

  public async waitForClient(
    filter?: IpcClientFilter,
    timeoutMs = 30000,
  ): Promise<IpcClientInfo> {
    await this.readyPromise;
    return await this.sendAsync({
      type: 'wait_client',
      filter,
      timeoutMs,
    });
  }

  public async listClients(filter?: IpcClientFilter): Promise<IpcClientInfo[]> {
    await this.readyPromise;
    return await this.sendAsync({
      type: 'list_clients',
      filter,
    });
  }

  public async request<T = any>(
    action: string,
    data: Record<string, any> = {},
    options?: IpcRequestOptions,
  ): Promise<T> {
    await this.readyPromise;
    return await this.sendAsync({
      type: 'rpc_async',
      action,
      data,
      options,
    });
  }

  /**
   * Registers a callback handler for JVM -> JS `CALLBACK_REQ` frames (`0x20`).
   * Works both while the main thread is idle (async `postMessage`) AND re-entrantly
   * while the main thread is blocked inside `requestSync` (`STATE_CALLBACK` fast path!).
   */
  public onCallback(handler: IpcCallbackHandler): () => void {
    this.callbackHandlers.add(handler);
    return () => {
      this.callbackHandlers.delete(handler);
    };
  }

  private runCallbackSync(
    payload: IpcCallbackPayload,
    clientId: string,
  ): IpcCallbackResult | undefined {
    for (const handler of this.callbackHandlers) {
      try {
        const res = handler(payload, clientId);
        if (res && typeof (res as any).then === 'function') {
          return {
            id: payload.id,
            success: false,
            error:
              'Async callback invoked inside synchronous requestSync() call; use a synchronous JS override function.',
          };
        }
        if (res !== undefined) return res as IpcCallbackResult;
      } catch (err: any) {
        return {
          id: payload.id,
          success: false,
          error: err?.message ?? String(err),
        };
      }
    }
    return undefined;
  }

  private async runCallbackAsync(
    payload: IpcCallbackPayload,
    clientId: string,
  ): Promise<IpcCallbackResult | undefined> {
    for (const handler of this.callbackHandlers) {
      try {
        const res = await handler(payload, clientId);
        if (res !== undefined) return res;
      } catch (err: any) {
        return {
          id: payload.id,
          success: false,
          error: err?.message ?? String(err),
        };
      }
    }
    return undefined;
  }

  /**
   * Executes an IPC RPC call **synchronously** from the main thread without blocking
   * the worker's socket I/O loop (uses `SharedArrayBuffer` + `Atomics.wait`).
   * Supports arbitrary-depth re-entrant JVM -> JS -> JVM callbacks via `STATE_CALLBACK`!
   */
  public requestSync<T = any>(
    action: string,
    data: Record<string, any> = {},
    options?: IpcRequestOptions,
  ): T {
    if (this.closed) {
      throw new Error('SyncIpcHost is closed');
    }
    const timeoutMs = options?.timeoutMs ?? this.timeoutMs;
    const deadline = Date.now() + timeoutMs;
    Atomics.store(this.header, 0, STATE_PENDING);
    Atomics.store(this.header, 1, 0);

    this.worker.postMessage({
      type: 'rpc_sync',
      action,
      data,
      options: { ...(options ?? {}), timeoutMs },
    });

    while (true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        Atomics.store(this.header, 0, STATE_IDLE);
        throw new Error(
          `SyncIpcHost timed out after ${timeoutMs}ms waiting for RPC "${action}"`,
        );
      }

      Atomics.wait(this.header, 0, STATE_PENDING, remaining);
      const state = Atomics.load(this.header, 0);

      if (state === STATE_CALLBACK) {
        const cbLen = Atomics.load(this.header, 2);
        const cbSlice = this.cbBuf.slice(0, cbLen);
        const cbMsg = JSON.parse(this.decoder.decode(cbSlice)) as {
          cbReqId: number;
          payload: IpcCallbackPayload;
          clientId: string;
        };
        // Reset state to IDLE before executing callback so nested requestSync() calls succeed!
        Atomics.store(this.header, 0, STATE_IDLE);
        let cbResult: IpcCallbackResult | undefined;
        try {
          cbResult = this.runCallbackSync(cbMsg.payload, cbMsg.clientId);
        } finally {
          // Restore STATE_PENDING BEFORE waking worker/JVM so the outer RPC reply cannot race!
          Atomics.store(this.header, 0, STATE_PENDING);
          this.worker.postMessage({
            type: 'callback_reply',
            cbReqId: cbMsg.cbReqId,
            result: cbResult,
          });
        }
        continue;
      }

      if (state === STATE_DONE_OK || state === STATE_DONE_ERR) {
        const len = Atomics.load(this.header, 1);
        Atomics.store(this.header, 0, STATE_IDLE);
        const slice = this.dataBuf.slice(0, len);
        const parsed = len > 0 ? JSON.parse(this.decoder.decode(slice)) : {};
        if (state === STATE_DONE_ERR) {
          throw new Error(
            parsed?.error || `SyncIpcHost RPC "${action}" failed`,
          );
        }
        return parsed as T;
      }
    }
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.sendAsync({ type: 'close' }).catch(() => {});
    } finally {
      try {
        this.worker.terminate();
      } catch {}
    }
  }
}
