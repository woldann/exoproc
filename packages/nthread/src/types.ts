import { ContextFlags } from 'bun-xffi';

export interface NThreadState {
  threadId: number;
  callRsp: string;
  savedContext: string;
  stubs: {
    spinStub: string;
    pushRetStub: string;
    pushRetRegKey: string;
    jumpStub: string;
    jumpRegKey: string;
    retStub: string;
    addRsp28RetStub: string;
  };
}

/**
 * Stack slack below the captured RSP reserved for the call-dispatch return chain.
 *
 * This must stay well clear of ordinary stack usage: after `releaseThread()` restores
 * the original RIP/RSP and resumes, ordinary execution (nested calls, function-local
 * frames) can push RSP down past this offset *before* any of its own `call`s overwrite
 * that memory with real return addresses. If a `ret` later executes with RSP still at
 * or below `callRsp`, it pops one of our stale dispatch-chain pointers (addRsp28RetStub/
 * spinStub) instead of a real return address and crashes. 256 bytes proved too small —
 * plausible internal call chains (loader lock, string conversion buffers, etc.) blow
 * past it — so this reserves a full page instead.
 */
export const STACK_ADD = -4096n;

/**
 * Context register groups we fetch/apply for redirection. INTEGER (GP regs) +
 * CONTROL (Rip/Rsp/EFlags/segments) + FLOATING_POINT (XMM). Fetching and
 * restoring with this set keeps the saved snapshot faithful enough that
 * releasing the thread lands it back exactly where it was.
 */
export const CTX_FLAGS =
  ContextFlags.INTEGER | ContextFlags.CONTROL | ContextFlags.FLOATING_POINT;

export interface NThreadOptions {
  /** Maximum ms to wait for the operation to complete. Default: 5000. */
  timeoutMs?: number;
  /** Poll interval (ms) used during redirection wait. Default: 2. */
  pollIntervalMs?: number;
  /** Optional cancellation signal. */
  signal?: AbortSignal;
  /**
   * Set to true if the thread is already parked at a spin/breakpoint stub (e.g. EB FE by nhook).
   * Skips initial jumpStub redirection and preserves original context.
   */
  isParked?: boolean;
}

export type InjectOptions = NThreadOptions;
export type ThreadCallOptions = NThreadOptions;
