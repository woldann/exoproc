import {
  InittableMiddlewareAccessor,
  RemoteCallableMemoryAccessor,
  type ISyncCallableMemoryAccessor,
  type CCallResult,
  type CFunction,
  normalizeType,
  MemoryProtection,
  WaitReturn,
  resolveAddress,
  stackAlign16,
  type IHostAccessor,
} from 'bun-xffi';
import { globalAddressAccess } from 'exoproc-utils';
import {
  getRandomSpinStub,
  getRandomPushretStub,
  getRandomJumpStub,
  getRandomRetStub,
  getRandomAddRsp28RetStub,
  registerThreadStubs,
  whenStubsReady,
  type ThreadStubs,
} from './stubs.js';
import * as Native from 'bun-winapi';
import {
  NoSleepAddressError,
  NoPushretAddressError,
  NoJumpAddressError,
  NoRetAddressError,
  NoAddRsp28RetAddressError,
  CallTimeoutError,
  CallThreadDiedError,
} from './errors.js';
import {
  decodeCallResult,
  encodeStackArg,
  encodeU64LE,
  getStackArgThunk,
  packRegisterArgs,
} from './abi.js';
import { waitForLanding, waitForLandingSync } from './waiter.js';
import { deserializeNThreadStubs, serializeNThreadState } from './state.js';
import {
  CTX_FLAGS,
  STACK_ADD,
  type InjectOptions,
  type NThreadOptions,
  type NThreadState,
  type ThreadCallOptions,
} from './types.js';

export type { InjectOptions, NThreadOptions, NThreadState, ThreadCallOptions };

/**
 * Thread redirection without `CreateRemoteThread` or machineCode allocation.
 *
 * A single `NThread` always manages exactly one redirected OS thread, so the
 * redirected-thread state and its suspend/resume/context primitives live
 * directly on `NThread` itself, operating on a plain `Native.Thread` held in
 * `nativeThread`.
 */
export class NThread extends InittableMiddlewareAccessor {
  private nativeThread?: Native.Thread;
  private suspendCount = 0;
  /** Full-fidelity snapshot of the pre-redirection context, restored on release. */
  public savedContext!: Native.ThreadContext;
  private _ctxFetched = false;
  public callRsp: bigint = 0n;
  public expectedRsp: bigint = 0n;
  public pollIntervalMs: number = 2;

  public stubs: Partial<ThreadStubs> = {};
  public debug = false;
  private _stackArgStubs = new Map<
    number,
    { address: bigint; key: string; owned: boolean }
  >();

  constructor(
    backend: ISyncCallableMemoryAccessor | number,
    public readonly threadId: number,
    public readonly options: NThreadOptions = {},
    root: IHostAccessor,
  ) {
    const actualBackend =
      typeof backend === 'number'
        ? new RemoteCallableMemoryAccessor(backend)
        : backend;
    super(actualBackend, root);
  }

  // No-op -- see IHostAccessor.registerChild's doc comment.
  registerChild(): void {}

  /** The OS thread ID of the redirected thread. Only valid once initialized. */
  get tid(): number {
    return this.nativeThread!.tid;
  }

  /** The live CONTEXT buffer of the redirected thread (read/write in place). */
  private get ctx(): Native.ThreadContext {
    return this.nativeThread!.context;
  }

  isCallRspSet(): boolean {
    return this.callRsp !== 0n;
  }

  isExpectedRspSet(): boolean {
    return this.expectedRsp !== 0n;
  }

  calcStackBegin(baseRsp: bigint = this.getContext().Rsp): bigint {
    return stackAlign16(baseRsp + STACK_ADD);
  }

  getPushRetStubReg(): bigint {
    return (this.getContext() as any)[
      (this.stubs as ThreadStubs).pushRetRegKey
    ];
  }

  setPushRetStubReg(reg: bigint): void {
    (this.ctx as any)[(this.stubs as ThreadStubs).pushRetRegKey] = reg;
  }

  getJumpStubReg(): bigint {
    return (this.getContext() as any)[(this.stubs as ThreadStubs).jumpRegKey];
  }

  setJumpStubReg(reg: bigint): void {
    (this.ctx as any)[(this.stubs as ThreadStubs).jumpRegKey] = reg;
  }

  getRSP(): bigint {
    return this.getContext().Rsp;
  }

  setRSP(rsp: bigint): void {
    this.ctx.Rsp = rsp;
  }

  getRIP(): bigint {
    return this.getContext().Rip;
  }

  setRIP(rip: bigint): void {
    this.ctx.Rip = rip;
  }

  getXmmFloat(n: 0 | 1 | 2 | 3): number {
    return this.ctx.getXmmFloat(n);
  }
  setXmmFloat(n: 0 | 1 | 2 | 3, v: number): void {
    this.ctx.setXmmFloat(n, v);
  }
  getXmmDouble(n: 0 | 1 | 2 | 3): number {
    return this.ctx.getXmmDouble(n);
  }
  setXmmDouble(n: 0 | 1 | 2 | 3, v: number): void {
    this.ctx.setXmmDouble(n, v);
  }

  /**
   * Returns the live context buffer, fetching it once if it hasn't been read
   * yet. Callers read/write register properties on it directly and then call
   * {@link applyContext} to push changes to the thread.
   */
  getContext(): Native.ThreadContext {
    if (!this._ctxFetched) {
      this.fetchContext();
    }
    return this.ctx;
  }

  /**
   * Copies a foreign context snapshot into the live buffer. A no-op when passed
   * the live context itself (callers usually mutate it in place).
   */
  setContext(ctx: Native.ThreadContext): void {
    if (ctx !== this.ctx) {
      this.ctx.copyFrom(ctx);
    }
  }

  // Deliberately never suspends around fetch/apply -- NThread suspends
  // exactly once during onInit()'s landing sequence and resumes once.
  fetchContext(): void {
    this.ctx.fetch(CTX_FLAGS);
    this._ctxFetched = true;
  }

  applyContext(): void {
    this.ctx.apply();
  }

  private suspendThread(): number {
    const result = this.nativeThread!.suspend();
    this.suspendCount++;
    return result;
  }

  private onceSuspendThread(): void {
    if (this.suspendCount === 0) {
      this.suspendThread();
    }
  }

  private resumeThread(): number {
    const result = this.nativeThread!.resume();
    if (result === 0) {
      this.suspendCount = 0;
    } else {
      this.suspendCount--;
    }
    return result;
  }

  private resumeAllThread(remaining: number = 0): void {
    while (this.suspendCount > remaining) {
      this.resumeThread();
    }
  }

  private releaseThread(): void {
    this.onceSuspendThread();
    if (this.savedContext) {
      this.ctx.copyFrom(this.savedContext);
      this.applyContext();
    }
    this.resumeAllThread();
    try {
      while (this.nativeThread && this.nativeThread.resume() > 0) {
        // drain extra suspensions
      }
    } catch {
      /* ignore */
    }
  }

  private closeThread(): void {
    try {
      this.releaseThread();
    } catch {
      // ignore
    }
    this.nativeThread?.close();
  }

  private makeLandingTarget() {
    return {
      pollIntervalMs: this.pollIntervalMs,
      spinStubAddress: BigInt((this.stubs as ThreadStubs).spinStub.address),
      nativeThread: this.nativeThread,
      fetchContext: () => this.fetchContext(),
      getRip: () => this.getContext().Rip,
      suspendThread: () => {
        this.suspendThread();
      },
    };
  }

  private ensureStubs(): ThreadStubs {
    if (this.options.pollIntervalMs) {
      this.pollIntervalMs = Math.max(0, this.options.pollIntervalMs);
    }

    if (!this.stubs.spinStub) {
      const sleep = getRandomSpinStub();
      if (!sleep) throw new NoSleepAddressError();
      this.stubs.spinStub = sleep;
    }
    if (!this.stubs.pushRetStub || !this.stubs.pushRetRegKey) {
      const randomPushret = getRandomPushretStub(this.stubs.pushRetRegKey);
      if (!randomPushret) throw new NoPushretAddressError();
      this.stubs.pushRetStub = randomPushret.stub;
      this.stubs.pushRetRegKey = randomPushret.regKey;
    }
    if (!this.stubs.jumpStub || !this.stubs.jumpRegKey) {
      const randomJump = getRandomJumpStub(this.stubs.jumpRegKey);
      if (!randomJump) throw new NoJumpAddressError();
      this.stubs.jumpStub = randomJump.stub;
      this.stubs.jumpRegKey = randomJump.regKey;
    }
    if (!this.stubs.retStub) {
      const ret = getRandomRetStub();
      if (!ret) throw new NoRetAddressError();
      this.stubs.retStub = ret;
    }
    if (!this.stubs.addRsp28RetStub) {
      const addRsp = getRandomAddRsp28RetStub();
      if (!addRsp) throw new NoAddRsp28RetAddressError();
      this.stubs.addRsp28RetStub = addRsp;
    }

    const stubs = this.stubs as ThreadStubs;
    registerThreadStubs(this.processId, stubs);
    return stubs;
  }

  /**
   * Thread is parked at spinStub. Re-capture savedContext after landing
   * (mirroring original C NThread's nthread_init_ex): if the thread was
   * suspended mid-syscall, the pre-redirect snapshot lacks the real return
   * registers (e.g. Rax/R10/R11). Restore only the fields overwritten by
   * the jump redirect itself (Rip, Rsp, jumpRegKey).
   */
  private recaptureSavedContext(
    origRip: bigint,
    origRsp: bigint,
    origJumpReg: bigint,
    jumpRegKey: ThreadStubs['jumpRegKey'],
  ): void {
    this.fetchContext();
    this.savedContext.copyFrom(this.ctx);
    this.savedContext.Rip = origRip;
    this.savedContext.Rsp = origRsp;
    this.savedContext[jumpRegKey] = origJumpReg;
  }

  private assertLanded(waitResult: WaitReturn, targetAddr: bigint): void {
    if (waitResult === WaitReturn.FAILED) {
      throw new CallThreadDiedError(targetAddr);
    }
    if (waitResult !== WaitReturn.OBJECT_0) {
      throw new CallTimeoutError(targetAddr, waitResult);
    }
  }

  // ── Accessor lifecycle ──────────────────────────────────────────────────

  protected override async onInit(): Promise<void> {
    await whenStubsReady();
    const stubs = this.ensureStubs();
    this.nativeThread = Native.Thread.open(this.threadId);

    try {
      this.onceSuspendThread();
      this.fetchContext();
      this.savedContext = this.ctx.clone();
      const origRip = this.savedContext.Rip;
      const origRsp = this.savedContext.Rsp;
      const origJumpReg = this.savedContext[stubs.jumpRegKey];

      if (this.options.isParked) {
        if (!this.isCallRspSet()) {
          const callRsp = this.calcStackBegin() - 136n;
          await this.backend.write(
            callRsp + 48n,
            encodeU64LE(BigInt(stubs.spinStub.address)),
          );
          await this.backend.write(
            callRsp,
            encodeU64LE(BigInt(stubs.addRsp28RetStub.address)),
          );
          this.callRsp = callRsp;
        }
        return;
      }

      this.setJumpStubReg(BigInt(stubs.spinStub.address));
      await this.root.call(stubs.jumpStub as any);
      this.recaptureSavedContext(
        origRip,
        origRsp,
        origJumpReg,
        stubs.jumpRegKey,
      );

      if (!this.isCallRspSet()) {
        const callRsp = this.calcStackBegin() - 136n;
        this.setPushRetStubReg(BigInt(stubs.spinStub.address));
        this.setRSP(callRsp + 56n);
        await this.root.call(stubs.pushRetStub as any);

        this.setPushRetStubReg(BigInt(stubs.addRsp28RetStub.address));
        this.setRSP(callRsp + 8n);
        await this.root.call(stubs.pushRetStub as any);

        this.callRsp = callRsp;
      }
    } catch (err) {
      this.closeThread();
      this.nativeThread = undefined;
      throw err;
    }
  }

  /** Synchronous twin of {@link onInit}. */
  protected override onInitSync(): void {
    const stubs = this.ensureStubs();
    this.nativeThread = Native.Thread.open(this.threadId);

    try {
      this.onceSuspendThread();
      this.fetchContext();
      this.savedContext = this.ctx.clone();
      const origRip = this.savedContext.Rip;
      const origRsp = this.savedContext.Rsp;
      const origJumpReg = this.savedContext[stubs.jumpRegKey];

      if (this.options.isParked) {
        if (!this.isCallRspSet()) {
          const callRsp = this.calcStackBegin() - 136n;
          this.backend.writeSync(
            callRsp + 48n,
            encodeU64LE(BigInt(stubs.spinStub.address)),
          );
          this.backend.writeSync(
            callRsp,
            encodeU64LE(BigInt(stubs.addRsp28RetStub.address)),
          );
          this.callRsp = callRsp;
        }
        return;
      }

      this.setJumpStubReg(BigInt(stubs.spinStub.address));
      this.root.callSync(stubs.jumpStub as any);
      this.recaptureSavedContext(
        origRip,
        origRsp,
        origJumpReg,
        stubs.jumpRegKey,
      );

      if (!this.isCallRspSet()) {
        const callRsp = this.calcStackBegin() - 136n;
        this.setPushRetStubReg(BigInt(stubs.spinStub.address));
        this.setRSP(callRsp + 56n);
        this.root.callSync(stubs.pushRetStub as any);

        this.setPushRetStubReg(BigInt(stubs.addRsp28RetStub.address));
        this.setRSP(callRsp + 8n);
        this.root.callSync(stubs.pushRetStub as any);

        this.callRsp = callRsp;
      }
    } catch (err) {
      this.closeThread();
      this.nativeThread = undefined;
      throw err;
    }
  }

  protected override async onDeinit(): Promise<void> {
    for (const [, entry] of this._stackArgStubs) {
      if (!entry.owned) continue;
      globalAddressAccess.revoke(entry.key, entry.address, this.processId);
      try {
        await this.free(entry.address);
      } catch {
        /* ignore */
      }
    }
    this._stackArgStubs.clear();
    if (this.nativeThread) {
      this.closeThread();
      this.nativeThread = undefined;
    }
  }

  protected override onDeinitSync(): void {
    for (const [, entry] of this._stackArgStubs) {
      if (!entry.owned) continue;
      globalAddressAccess.revoke(entry.key, entry.address, this.processId);
      try {
        this.freeSync(entry.address);
      } catch {
        /* ignore */
      }
    }
    this._stackArgStubs.clear();
    if (this.nativeThread) {
      this.closeThread();
      this.nativeThread = undefined;
    }
  }

  // ── Hibernation / state persistence ─────────────────────────────────────

  /** Captures the full state descriptor (registers, callRsp, stubs) without closing the thread. */
  public saveState(): NThreadState {
    if (!this.nativeThread) {
      throw new Error('NThread is not initialized or already closed');
    }
    return serializeNThreadState(
      this.threadId,
      this.callRsp,
      this.savedContext,
      this.stubs,
    );
  }

  /**
   * Puts this NThread into hibernation: closes the host handle while leaving
   * the remote thread parked at spinStub (EB FE / jmp $).
   */
  public hibernate(): NThreadState {
    const state = this.saveState();
    this.nativeThread!.close();
    this.nativeThread = undefined;
    this.markUninitialized();
    return state;
  }

  /** Resumes this NThread from a hibernated state descriptor without re-hijacking. */
  public resumeFromHibernation(state: NThreadState): void {
    this.nativeThread = Native.Thread.open(state.threadId);
    if (!this.nativeThread.isValid()) {
      throw new Error(`Failed to open hibernated thread ${state.threadId}`);
    }

    this.suspendCount = 1;
    this.stubs = deserializeNThreadStubs(state.stubs);
    this.savedContext = new Native.ThreadContext(this.nativeThread);
    this.savedContext.fromBase64(state.savedContext);
    this.callRsp = BigInt(state.callRsp);
    this.expectedRsp = 0n;
    this._ctxFetched = false;
    this.markInitialized();
  }

  /** Factory function that constructs an NThread directly from a hibernated state. */
  static restoreFromState(
    backendOrPid: ISyncCallableMemoryAccessor | number,
    state: NThreadState,
    options: NThreadOptions = {},
    root?: IHostAccessor,
  ): NThread {
    const nt = new NThread(backendOrPid, state.threadId, options, root!);
    nt.resumeFromHibernation(state);
    return nt;
  }

  // ── Remote call dispatch ────────────────────────────────────────────────

  private async ensureStackArgStub(nStack: number): Promise<bigint> {
    const cached = this._stackArgStubs.get(nStack);
    if (cached) return cached.address;

    const thunk = getStackArgThunk(nStack);
    const shared = globalAddressAccess.find(thunk.key, this.processId);
    let stubAddr: bigint;
    let owned = false;
    if (shared) {
      stubAddr = shared.address;
    } else {
      const code = Buffer.from(thunk.bytes!);
      const allocAddr = await this.alloc(
        Math.max(16, code.length),
        null,
        MemoryProtection.EXECUTE_READWRITE,
      );
      await this.write(allocAddr, code);
      stubAddr = BigInt(resolveAddress(allocAddr));
      globalAddressAccess.grant(thunk.key, stubAddr, this.processId);
      owned = true;
    }
    this._stackArgStubs.set(nStack, {
      address: stubAddr,
      key: thunk.key,
      owned,
    });
    return stubAddr;
  }

  private ensureStackArgStubSync(nStack: number): bigint {
    const cached = this._stackArgStubs.get(nStack);
    if (cached) return cached.address;

    const thunk = getStackArgThunk(nStack);
    const shared = globalAddressAccess.find(thunk.key, this.processId);
    let stubAddr: bigint;
    let owned = false;
    if (shared) {
      stubAddr = shared.address;
    } else {
      const code = Buffer.from(thunk.bytes!);
      const allocAddr = this.allocSync(
        Math.max(16, code.length),
        null,
        MemoryProtection.EXECUTE_READWRITE,
      );
      this.writeSync(allocAddr, code);
      stubAddr = BigInt(resolveAddress(allocAddr));
      globalAddressAccess.grant(thunk.key, stubAddr, this.processId);
      owned = true;
    }
    this._stackArgStubs.set(nStack, {
      address: stubAddr,
      key: thunk.key,
      owned,
    });
    return stubAddr;
  }

  private dispatchPreparedCall(
    targetAddr: bigint,
    normalizedArgTypes: string[],
    args: unknown[],
  ): void {
    const ctx = this.getContext();
    packRegisterArgs(ctx, normalizedArgTypes, args);
    ctx.Rip = targetAddr;
    if (this.isCallRspSet()) {
      ctx.Rsp = this.callRsp;
    }
    this.setContext(ctx);
    this.applyContext();
    this.resumeThread();
  }

  protected override async callAfterInit(
    func: CFunction,
    args: any[],
  ): Promise<CCallResult> {
    if (!this.nativeThread) {
      throw new Error('NThread is not initialized.');
    }

    if (
      typeof (func as any).shouldCloneForAccessor === 'function' &&
      (func as any).shouldCloneForAccessor(this)
    ) {
      const addr = await this.root.machineCode(func as any);
      func = (func as any).cloneForAddress(addr);
    }

    const timeoutMs = this.options.timeoutMs ?? 15000;
    const normalizedArgTypes = (func.args ?? []).map((t) => normalizeType(t));
    const returnsType = normalizeType(func.returns);
    const targetAddr = BigInt(func.ptr);
    const nStack = Math.max(0, args.length - 4);
    const stubs = this.stubs as ThreadStubs;

    if (nStack > 0) {
      const stubAddr = await this.ensureStackArgStub(nStack);
      await this.write(this.callRsp, encodeU64LE(stubAddr));
      for (let i = 4; i < args.length; i++) {
        const slotBuf = encodeStackArg(normalizedArgTypes[i] ?? 'ptr', args[i]);
        await this.write(this.callRsp + 40n + BigInt((i - 4) * 8), slotBuf);
      }
      await this.write(
        this.callRsp + 48n + BigInt(nStack * 8),
        encodeU64LE(BigInt(stubs.spinStub.address)),
      );
    }

    this.dispatchPreparedCall(targetAddr, normalizedArgTypes, args);

    let waitResult: WaitReturn = WaitReturn.FAILED;
    try {
      waitResult = await waitForLanding(
        this.makeLandingTarget(),
        timeoutMs,
        this.options.signal,
      );
    } finally {
      if (nStack > 0) {
        try {
          await this.write(
            this.callRsp,
            encodeU64LE(BigInt(stubs.addRsp28RetStub.address)),
          );
          await this.write(
            this.callRsp + 48n,
            encodeU64LE(BigInt(stubs.spinStub.address)),
          );
        } catch {
          /* ignore restore errors */
        }
      }
    }

    this.assertLanded(waitResult, targetAddr);
    return decodeCallResult(
      this.getContext(),
      returnsType,
      func.returns,
      this.expectedRsp,
    );
  }

  /** Synchronous twin of {@link callAfterInit} using a busy-spin waiter. */
  public override callSync(func: CFunction, ...args: any[]): CCallResult {
    if (!this.isInitializingSync) {
      this.initSync();
    }
    if (!this.nativeThread) {
      throw new Error('NThread is not initialized.');
    }

    if (
      typeof (func as any).shouldCloneForAccessor === 'function' &&
      (func as any).shouldCloneForAccessor(this)
    ) {
      const addr = this.root.machineCodeSync(func as any);
      func = (func as any).cloneForAddress(addr);
    }

    const timeoutMs = this.options.timeoutMs ?? 15000;
    const normalizedArgTypes = (func.args ?? []).map((t) => normalizeType(t));
    const returnsType = normalizeType(func.returns);
    const targetAddr = BigInt(func.ptr);
    const nStack = Math.max(0, args.length - 4);
    const stubs = this.stubs as ThreadStubs;

    if (nStack > 0) {
      const stubAddr = this.ensureStackArgStubSync(nStack);
      this.writeSync(this.callRsp, encodeU64LE(stubAddr));
      for (let i = 4; i < args.length; i++) {
        const slotBuf = encodeStackArg(normalizedArgTypes[i] ?? 'ptr', args[i]);
        this.writeSync(this.callRsp + 40n + BigInt((i - 4) * 8), slotBuf);
      }
      this.writeSync(
        this.callRsp + 48n + BigInt(nStack * 8),
        encodeU64LE(BigInt(stubs.spinStub.address)),
      );
    }

    this.dispatchPreparedCall(targetAddr, normalizedArgTypes, args);

    let waitResult: WaitReturn = WaitReturn.FAILED;
    try {
      waitResult = waitForLandingSync(
        this.makeLandingTarget(),
        timeoutMs,
        this.options.signal,
      );
    } finally {
      if (nStack > 0) {
        try {
          this.writeSync(
            this.callRsp,
            encodeU64LE(BigInt(stubs.addRsp28RetStub.address)),
          );
          this.writeSync(
            this.callRsp + 48n,
            encodeU64LE(BigInt(stubs.spinStub.address)),
          );
        } catch {
          /* ignore restore errors */
        }
      }
    }

    this.assertLanded(waitResult, targetAddr);
    return decodeCallResult(
      this.getContext(),
      returnsType,
      func.returns,
      this.expectedRsp,
    );
  }
}
