/**
 * Tiny standalone Bun Worker for `WorkerLocalAccessor.call()`.
 *
 * Zero workspace imports (only `bun:ffi`'s `CFunction`) so it bundles to ~1 KB
 * and loads cleanly both from disk and as an embedded `--asset` inside AOT
 * executables. Runs native Win32 calls on a dedicated OS thread so blocking
 * calls (e.g. `SendMessageW`, `Sleep`) never freeze the caller's event loop.
 */
import {
  CFunction as BunCFunction,
  type FFITypeOrString,
  type Pointer,
} from 'bun:ffi';

interface CallRequest {
  id: number;
  address: string; // hex string to stay safe across 64-bit pointers
  returns: FFITypeOrString;
  argTypes: FFITypeOrString[];
  args: unknown[];
}

const fnCache = new Map<string, (...args: unknown[]) => unknown>();

function getBoundFunction(
  address: string,
  returns: FFITypeOrString,
  argTypes: FFITypeOrString[],
): (...args: unknown[]) => unknown {
  const key = `${address}|${String(returns)}|${argTypes.map(String).join(',')}`;
  let cached = fnCache.get(key);
  if (cached) return cached;

  const ptrNum = BigInt(address);
  cached = BunCFunction({
    ptr: Number(ptrNum) as Pointer,
    returns,
    args: argTypes,
  }) as unknown as (...callArgs: unknown[]) => unknown;
  fnCache.set(key, cached);
  return cached;
}

function post(msg: unknown): void {
  (globalThis as unknown as { postMessage: (m: unknown) => void }).postMessage(
    msg,
  );
}

(
  globalThis as unknown as {
    onmessage: ((ev: MessageEvent) => void) | null;
  }
).onmessage = (ev: MessageEvent) => {
  const msg = ev.data as CallRequest;
  try {
    const fn = getBoundFunction(msg.address, msg.returns, msg.argTypes);
    const result = fn(...msg.args);
    post({ id: msg.id, ok: true, result });
  } catch (err: unknown) {
    const e = err instanceof Error ? err : new Error(String(err));
    post({ id: msg.id, ok: false, error: e.message, stack: e.stack });
  }
};
