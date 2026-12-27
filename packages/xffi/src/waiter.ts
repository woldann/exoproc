import { ptr } from 'bun:ffi';
import { Kernel32Impl } from './win/kernel32.js';
import { WorkerLocalAccessor } from './worker-local-accessor.js';

export type WaitOutcome = 'signaled' | 'timeout' | 'error';

const WAIT_OBJECT_0 = 0;
const WAIT_TIMEOUT = 258;
const WAIT_FAILED = 0xffffffff;
/** `WaitForMultipleObjects` allows at most 64 handles; slot 0 is the wake event. */
const MAX_REAL_SLOTS = 63;
const MAX_FINITE_TIMEOUT_MS = 0xfffffffe;
/** Never pass literal `INFINITE` so invalidated handles are still caught promptly. */
const SELF_HEAL_INTERVAL_MS = 2000;

const INSTANT_CHECKS = 3;
const MAX_POLL_INTERVAL_MS = 10;

function pollDelayMs(attempt: number): number {
  if (attempt < INSTANT_CHECKS) return 0;
  return Math.min(attempt - INSTANT_CHECKS + 1, MAX_POLL_INTERVAL_MS);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitAsyncPolling(
  handle: bigint,
  timeoutMs: number,
): Promise<WaitOutcome> {
  const deadline = timeoutMs < 0 ? Infinity : performance.now() + timeoutMs;

  for (let attempt = 0; ; attempt++) {
    const result = Kernel32Impl.WaitForSingleObject(handle, 0);
    if (result === WAIT_OBJECT_0) return 'signaled';
    if (result === WAIT_FAILED) return 'error';
    if (performance.now() >= deadline) return 'timeout';
    const delay = pollDelayMs(attempt);
    if (delay > 0) await sleep(delay);
  }
}

interface WaitEntry {
  readonly handle: bigint;
  readonly deadline: number;
  readonly resolve: (outcome: WaitOutcome) => void;
}

const handlesBuf = new BigUint64Array(MAX_REAL_SLOTS + 1);
const entries: WaitEntry[] = [];

let waiterWorker: WorkerLocalAccessor | null = null;
let wakeHandle = 0n;
let loopRunning = false;
let waiting = false;

function ensureWorkerAndWake(): WorkerLocalAccessor | null {
  if (!wakeHandle) {
    const h = BigInt(Kernel32Impl.CreateEventA(0, 0, 0, 0));
    if (!h) return null;
    wakeHandle = h;
  }
  if (!waiterWorker) {
    waiterWorker = new WorkerLocalAccessor();
  }
  return waiterWorker;
}

function drainReadyOrExpired(): boolean {
  const now = Date.now();
  let resolvedAny = false;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    const r = Kernel32Impl.WaitForSingleObject(entry.handle, 0);
    if (r === WAIT_OBJECT_0) {
      entries.splice(i, 1);
      entry.resolve('signaled');
      resolvedAny = true;
    } else if (r === WAIT_FAILED) {
      entries.splice(i, 1);
      entry.resolve('error');
      resolvedAny = true;
    } else if (now >= entry.deadline) {
      entries.splice(i, 1);
      entry.resolve('timeout');
      resolvedAny = true;
    }
  }
  return resolvedAny;
}

async function runLoop(worker: WorkerLocalAccessor): Promise<void> {
  loopRunning = true;
  try {
    while (entries.length > 0) {
      if (drainReadyOrExpired()) continue;
      if (entries.length === 0) break;

      const snapshot = entries.slice();
      const count = snapshot.length + 1;
      handlesBuf[0] = wakeHandle;
      let minDeadline = Infinity;
      for (let i = 0; i < snapshot.length; i++) {
        const entry = snapshot[i]!;
        handlesBuf[i + 1] = entry.handle;
        if (entry.deadline < minDeadline) minDeadline = entry.deadline;
      }

      const timeoutMs =
        minDeadline === Infinity
          ? SELF_HEAL_INTERVAL_MS
          : Math.max(
              0,
              Math.min(
                Math.ceil(minDeadline - Date.now()),
                MAX_FINITE_TIMEOUT_MS,
              ),
            );

      waiting = true;
      let ret: number;
      try {
        ret = Number(
          await worker.call(
            Kernel32Impl.WaitForMultipleObjects,
            count,
            ptr(handlesBuf),
            0,
            timeoutMs,
          ),
        );
      } catch {
        // Worker unavailable (e.g. missing sidecar asset): drain remaining via polling.
        const remaining = entries.splice(0, entries.length);
        for (const entry of remaining) {
          const left =
            entry.deadline === Infinity
              ? -1
              : Math.max(0, entry.deadline - Date.now());
          void waitAsyncPolling(entry.handle, left).then(entry.resolve);
        }
        return;
      } finally {
        waiting = false;
      }

      if (ret === WAIT_OBJECT_0 || ret === WAIT_TIMEOUT) {
        continue;
      }
      if (ret > WAIT_OBJECT_0 && ret < WAIT_OBJECT_0 + count) {
        const fired = snapshot[ret - 1]!;
        const idx = entries.indexOf(fired);
        if (idx !== -1) {
          entries.splice(idx, 1);
          fired.resolve('signaled');
        }
        continue;
      }
      if (ret === WAIT_FAILED && !drainReadyOrExpired()) {
        await sleep(1);
      }
    }
  } finally {
    loopRunning = false;
  }
}

/**
 * Waits for `handle` to signal, or `timeoutMs` to elapse (pass a negative
 * number for an infinite wait), without blocking the calling thread.
 *
 * Uses a single dedicated `WorkerLocalAccessor` calling
 * `WaitForMultipleObjects` over up to 63 concurrent handles (slot 0 is an
 * auto-reset wake event). Overflow waits or environments without the worker
 * asset cleanly fall back to `waitAsyncPolling`.
 */
export async function waitAsync(
  handle: bigint,
  timeoutMs: number,
): Promise<WaitOutcome> {
  const immediate = Kernel32Impl.WaitForSingleObject(handle, 0);
  if (immediate === WAIT_OBJECT_0) return 'signaled';
  if (immediate === WAIT_FAILED) return 'error';
  if (timeoutMs === 0) return 'timeout';

  if (entries.length >= MAX_REAL_SLOTS) {
    return waitAsyncPolling(handle, timeoutMs);
  }

  const worker = ensureWorkerAndWake();
  if (!worker) {
    return waitAsyncPolling(handle, timeoutMs);
  }

  return new Promise<WaitOutcome>((resolve) => {
    entries.push({
      handle,
      deadline: timeoutMs < 0 ? Infinity : Date.now() + timeoutMs,
      resolve,
    });
    if (waiting) {
      Kernel32Impl.SetEvent(wakeHandle);
    }
    if (!loopRunning) {
      void runLoop(worker);
    }
  });
}
