import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ptr as ffiPtr, type FFITypeOrString } from 'bun:ffi';
import { LocalMemoryAccessor } from './accessor/index.js';
import type { CFunction } from './cfunction.js';
import { resolveAddress } from './ffi.js';
import type { ICallableMemoryAccessor } from './iaccessor.js';
import {
  mapToBunFFIType,
  type CCallResult,
  type CTypeOrString,
} from './types.js';

interface PendingCall {
  resolve: (value: CCallResult) => void;
  reject: (err: Error) => void;
  /** Keep caller-owned TypedArrays/Buffers rooted until the Worker finishes. */
  keepAlive: unknown[];
}

interface WorkerResponse {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: string;
  stack?: string;
}

let cachedWorkerUrl: string | null = null;

function getWorkerCacheDir(): string {
  if (process.platform === 'win32') {
    const base =
      process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
    return join(base, 'exoproc', 'cache', 'workers');
  }
  const base = process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache');
  return join(base, 'exoproc', 'deps', 'workers');
}

function stageWorkerBytes(bytes: Uint8Array): string {
  const hash = Bun.hash(bytes).toString(16);
  const dir = getWorkerCacheDir();
  mkdirSync(dir, { recursive: true });
  const outPath = join(dir, `local-call-worker-${hash}.js`);
  if (!existsSync(outPath)) {
    writeFileSync(outPath, bytes);
  }
  return pathToFileURL(outPath).href;
}

async function resolveLocalCallWorkerUrl(): Promise<string> {
  if (cachedWorkerUrl) return cachedWorkerUrl;

  const ext = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
  try {
    const siblingUrl = new URL(`./local-call-worker${ext}`, import.meta.url);
    if (siblingUrl.protocol === 'file:') {
      const siblingPath = fileURLToPath(siblingUrl);
      if (existsSync(siblingPath)) {
        cachedWorkerUrl = siblingPath.endsWith('.js')
          ? stageWorkerBytes(readFileSync(siblingPath))
          : siblingUrl.href;
        return cachedWorkerUrl;
      }
    }
  } catch {}

  const fallbacks = [
    join(process.cwd(), 'packages', 'xffi', 'dist', 'local-call-worker.js'),
    join(process.cwd(), 'packages', 'xffi', 'src', 'local-call-worker.ts'),
  ];
  for (const candidate of fallbacks) {
    if (existsSync(candidate)) {
      cachedWorkerUrl = candidate.endsWith('.js')
        ? stageWorkerBytes(readFileSync(candidate))
        : pathToFileURL(candidate).href;
      return cachedWorkerUrl;
    }
  }

  const embedded = (
    globalThis as unknown as { Bun?: { embeddedFiles?: Blob[] } }
  ).Bun?.embeddedFiles;
  if (embedded?.length) {
    const asset = embedded.find((f) =>
      String((f as { name?: string }).name ?? '').includes('local-call-worker'),
    );
    if (asset) {
      const bytes = new Uint8Array(await asset.arrayBuffer());
      cachedWorkerUrl = stageWorkerBytes(bytes);
      return cachedWorkerUrl;
    }
  }

  throw new Error('Could not locate local-call-worker script');
}

function normalizeArgForWorker(
  arg: unknown,
  argType: FFITypeOrString,
  keepAlive: unknown[],
): unknown {
  if (arg === null || arg === undefined) return 0;
  if (typeof arg === 'boolean') return arg ? 1 : 0;
  if (typeof arg === 'bigint' || typeof arg === 'number') return arg;
  if (typeof arg === 'string') return arg;

  if (ArrayBuffer.isView(arg)) {
    const view = new Uint8Array(arg.buffer, arg.byteOffset, arg.byteLength);
    keepAlive.push(arg);
    return Number(ffiPtr(view));
  }

  if (arg instanceof ArrayBuffer) {
    const view = new Uint8Array(arg);
    keepAlive.push(view);
    return Number(ffiPtr(view));
  }

  if (typeof arg === 'object') {
    if ('address' in arg || 'ptr' in arg) {
      keepAlive.push(arg);
      return resolveAddress(arg);
    }
  }

  if (argType === 'ptr') {
    return resolveAddress(arg);
  }
  return arg;
}

/**
 * Local process memory accessor whose `call()` executes native functions on a
 * dedicated OS Worker thread.
 *
 * - Memory ops (`read`, `write`, `alloc`, `free`, `protect`, `query`, `scan`)
 *   stay synchronous & zero-overhead via `LocalMemoryAccessor`.
 * - `call(fn, ...args)` dispatches to `local-call-worker.js` and awaits the
 *   result so blocking Win32 calls (e.g. `SendMessageW`, `Sleep`) never freeze
 *   the caller's event loop or deadlock active hook NamedPipe servers.
 * - `dispose()` terminates the worker thread immediately (enabling hard
 *   cancellation of hung synchronous Win32 calls).
 */
export class WorkerLocalAccessor
  extends LocalMemoryAccessor
  implements ICallableMemoryAccessor
{
  private worker: Worker | null = null;
  private workerPromise: Promise<Worker> | null = null;
  private pending = new Map<number, PendingCall>();
  private nextId = 1;
  private disposed = false;

  private ensureWorker(): Promise<Worker> {
    if (this.disposed) {
      return Promise.reject(new Error('WorkerLocalAccessor has been disposed'));
    }
    if (this.workerPromise) return this.workerPromise;

    this.workerPromise = (async () => {
      const workerUrl = await resolveLocalCallWorkerUrl();
      if (this.disposed) {
        throw new Error('WorkerLocalAccessor has been disposed');
      }
      const worker = new Worker(workerUrl);
      this.worker = worker;

      worker.onmessage = (ev: MessageEvent) => {
        const msg = ev.data as WorkerResponse;
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (this.pending.size === 0) {
          (worker as any).unref?.();
        }
        if (msg.ok) {
          entry.resolve(msg.result);
        } else {
          const err = new Error(msg.error ?? 'Worker call failed');
          if (msg.stack) err.stack = msg.stack;
          entry.reject(err);
        }
      };

      worker.onerror = (ev) => {
        (worker as any).unref?.();
        const err =
          ev instanceof Error ? ev : new Error(ev?.message ?? 'Worker error');
        this.rejectAllPending(err);
      };

      return worker;
    })();

    return this.workerPromise;
  }

  private rejectAllPending(err: Error): void {
    for (const entry of this.pending.values()) {
      entry.reject(err);
    }
    this.pending.clear();
  }

  override async call(func: CFunction, ...args: any[]): Promise<CCallResult> {
    const worker = await this.ensureWorker();
    const id = this.nextId++;
    const fnAddr = BigInt(resolveAddress(func));
    const argTypes: FFITypeOrString[] = (
      (func.args ?? []) as readonly CTypeOrString[]
    ).map((t) => mapToBunFFIType(t));
    const returns: FFITypeOrString = mapToBunFFIType(func.returns ?? 'ptr');

    const keepAlive: unknown[] = [];
    const normalizedArgs = args.map((arg, i) =>
      normalizeArgForWorker(arg, argTypes[i] ?? 'ptr', keepAlive),
    );

    return await new Promise<CCallResult>((resolve, reject) => {
      if (this.pending.size === 0) {
        (worker as any).ref?.();
      }
      this.pending.set(id, { resolve, reject, keepAlive });
      worker.postMessage({
        id,
        address: `0x${fnAddr.toString(16)}`,
        returns,
        argTypes,
        args: normalizedArgs,
      });
    });
  }

  /**
   * Terminates the current backing worker thread and rejects any in-flight
   * calls while keeping this accessor reusable for future calls.
   */
  reset(): void {
    const worker = this.worker;
    this.worker = null;
    this.workerPromise = null;
    this.rejectAllPending(new Error('WorkerLocalAccessor reset'));
    if (worker) {
      worker.terminate();
    }
  }

  /** Terminates the backing worker thread and rejects any in-flight calls. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.reset();
  }
}
