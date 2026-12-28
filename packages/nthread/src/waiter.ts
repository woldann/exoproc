import { INFINITE, WaitReturn } from 'bun-xffi';
import type * as Native from 'bun-winapi';
import { WaitAbortedError } from './errors.js';

export interface LandingWaitContext {
  pollIntervalMs: number;
  spinStubAddress: bigint;
  nativeThread?: Native.Thread;
  fetchContext(): void;
  getRip(): bigint;
  suspendThread(): void;
}

export async function sleepAbortable(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (!signal) {
    await new Promise((resolve) => setTimeout(resolve, ms));
    return;
  }

  if (signal.aborted) {
    throw new WaitAbortedError();
  }

  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      reject(new WaitAbortedError());
    };

    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);

    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Waits for the redirected thread to land back at the sleep stub. */
export async function waitForLanding(
  target: LandingWaitContext,
  timeoutMs: number = INFINITE as number,
  signal?: AbortSignal,
): Promise<WaitReturn> {
  const pollIntervalMs = Math.max(0, target.pollIntervalMs | 0);
  const deadline =
    timeoutMs === (INFINITE as number)
      ? Number.POSITIVE_INFINITY
      : Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (signal?.aborted) {
      throw new WaitAbortedError();
    }

    try {
      target.fetchContext();
      if (BigInt(target.getRip()) === target.spinStubAddress) {
        target.suspendThread();
        return WaitReturn.OBJECT_0;
      }
    } catch {
      if (target.nativeThread) {
        const res = await target.nativeThread.wait(0);
        if (res === WaitReturn.OBJECT_0) {
          return WaitReturn.FAILED;
        }
        return res;
      }
      return WaitReturn.FAILED;
    }

    if (pollIntervalMs === 0) {
      await sleepAbortable(0, signal);
      continue;
    }

    const remainingMs = deadline - Date.now();
    const sleepMs = Math.min(pollIntervalMs, remainingMs);
    await sleepAbortable(sleepMs, signal);
  }

  return WaitReturn.TIMEOUT;
}
