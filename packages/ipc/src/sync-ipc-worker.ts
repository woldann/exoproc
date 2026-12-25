import {
  IpcServer,
  type IpcCallbackPayload,
  type IpcCallbackResult,
} from './server.js';
import type { IpcClientFilter } from './protocol.js';

declare const self: Worker;

const STATE_IDLE = 0;
const STATE_PENDING = 1;
const STATE_DONE_OK = 2;
const STATE_DONE_ERR = 3;
const STATE_CALLBACK = 4;
const HEADER_BYTES = 32;
const CB_BUFFER_BYTES = 262144; // 256 KB dedicated callback handoff buffer

let server: IpcServer | null = null;
let header: Int32Array | null = null;
let cbBuf: Uint8Array | null = null;
let dataBuf: Uint8Array | null = null;
const encoder = new TextEncoder();
let nextCbReqId = 1;
const pendingCallbacks = new Map<
  number,
  (result: IpcCallbackResult | undefined) => void
>();

function writeSyncResponse(ok: boolean, payload: unknown): void {
  if (!header || !dataBuf) return;
  try {
    const json = JSON.stringify(payload);
    const bytes = encoder.encode(json);
    if (bytes.byteLength > dataBuf.byteLength) {
      const errBytes = encoder.encode(
        JSON.stringify({
          error: `SyncIpcHost response (${bytes.byteLength} bytes) exceeds shared buffer (${dataBuf.byteLength} bytes)`,
        }),
      );
      dataBuf.set(errBytes, 0);
      Atomics.store(header, 1, errBytes.byteLength);
      Atomics.store(header, 0, STATE_DONE_ERR);
      Atomics.notify(header, 0, 1);
      return;
    }
    dataBuf.set(bytes, 0);
    Atomics.store(header, 1, bytes.byteLength);
    Atomics.store(header, 0, ok ? STATE_DONE_OK : STATE_DONE_ERR);
    Atomics.notify(header, 0, 1);
  } catch (err: any) {
    const errBytes = encoder.encode(
      JSON.stringify({ error: err?.message ?? String(err) }),
    );
    dataBuf.set(errBytes, 0);
    Atomics.store(header, 1, errBytes.byteLength);
    Atomics.store(header, 0, STATE_DONE_ERR);
    Atomics.notify(header, 0, 1);
  }
}

self.onmessage = async (event: MessageEvent) => {
  const msg = event.data as any;
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'callback_reply') {
    const resolver = pendingCallbacks.get(msg.cbReqId);
    if (resolver) {
      pendingCallbacks.delete(msg.cbReqId);
      resolver(msg.result);
    }
    return;
  }

  if (msg.type === 'init') {
    try {
      const sab = msg.sab as SharedArrayBuffer;
      header = new Int32Array(sab, 0, HEADER_BYTES / 4);
      cbBuf = new Uint8Array(sab, HEADER_BYTES, CB_BUFFER_BYTES);
      dataBuf = new Uint8Array(sab, HEADER_BYTES + CB_BUFFER_BYTES);
      Atomics.store(header, 0, STATE_IDLE);
      server = new IpcServer({
        pipePath: msg.pipePath,
        name: msg.name,
        timeoutMs: msg.timeoutMs ?? 15000,
        unref: false,
      });
      server.onCallback(
        (payload: IpcCallbackPayload, clientId: string) =>
          new Promise<IpcCallbackResult | undefined>((resolve) => {
            const cbReqId = nextCbReqId++;
            pendingCallbacks.set(cbReqId, resolve);

            // Fast re-entrant path: if main thread is currently waiting inside requestSync(),
            // wake it directly via SharedArrayBuffer STATE_CALLBACK so nested sync RPCs never deadlock!
            if (header && cbBuf && Atomics.load(header, 0) === STATE_PENDING) {
              try {
                const encoded = encoder.encode(
                  JSON.stringify({ cbReqId, payload, clientId }),
                );
                if (encoded.byteLength <= cbBuf.byteLength) {
                  cbBuf.set(encoded, 0);
                  Atomics.store(header, 2, encoded.byteLength);
                  Atomics.store(header, 3, cbReqId);
                  if (
                    Atomics.compareExchange(
                      header,
                      0,
                      STATE_PENDING,
                      STATE_CALLBACK,
                    ) === STATE_PENDING
                  ) {
                    Atomics.notify(header, 0, 1);
                    return;
                  }
                }
              } catch {}
            }

            // Idle main-thread path: deliver via normal postMessage event loop
            self.postMessage({
              type: 'callback_req',
              cbReqId,
              payload,
              clientId,
            });
          }),
      );
      const pipePath = await server.listen();
      self.postMessage({
        type: 'ready',
        pipePath,
        name: server.name,
      });
    } catch (err: any) {
      self.postMessage({
        type: 'init_error',
        error: err?.message ?? String(err),
      });
    }
    return;
  }

  if (msg.type === 'wait_client') {
    try {
      if (!server) throw new Error('SyncIpcHost server not initialized');
      const info = await server.waitForClient(
        msg.filter as IpcClientFilter | undefined,
        msg.timeoutMs ?? 30000,
      );
      self.postMessage({ type: 'reply', id: msg.id, ok: true, result: info });
    } catch (err: any) {
      self.postMessage({
        type: 'reply',
        id: msg.id,
        ok: false,
        error: err?.message ?? String(err),
      });
    }
    return;
  }

  if (msg.type === 'list_clients') {
    try {
      const clients = server ? server.getClients(msg.filter) : [];
      self.postMessage({
        type: 'reply',
        id: msg.id,
        ok: true,
        result: clients,
      });
    } catch (err: any) {
      self.postMessage({
        type: 'reply',
        id: msg.id,
        ok: false,
        error: err?.message ?? String(err),
      });
    }
    return;
  }

  if (msg.type === 'rpc_async') {
    try {
      if (!server) throw new Error('SyncIpcHost server not initialized');
      const res = await server.request(msg.action, msg.data, msg.options);
      self.postMessage({ type: 'reply', id: msg.id, ok: true, result: res });
    } catch (err: any) {
      self.postMessage({
        type: 'reply',
        id: msg.id,
        ok: false,
        error: err?.message ?? String(err),
      });
    }
    return;
  }

  if (msg.type === 'rpc_sync') {
    try {
      if (!server) throw new Error('SyncIpcHost server not initialized');
      const res = await server.request(msg.action, msg.data, msg.options);
      writeSyncResponse(true, res);
    } catch (err: any) {
      writeSyncResponse(false, { error: err?.message ?? String(err) });
    }
    return;
  }

  if (msg.type === 'close') {
    try {
      if (server) {
        await server.close();
        server = null;
      }
      self.postMessage({ type: 'reply', id: msg.id, ok: true, result: true });
    } catch (err: any) {
      self.postMessage({
        type: 'reply',
        id: msg.id,
        ok: false,
        error: err?.message ?? String(err),
      });
    }
  }
};
