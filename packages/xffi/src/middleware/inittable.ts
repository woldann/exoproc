import type { AddressLike } from '../pointer.js';
import type { CFunction } from '../cfunction.js';
import type { CMachineCode } from '../cmachinecode.js';
import type { CCallResult } from '../types.js';
import type {
  AllocNearOptions,
  ISyncCallableMemoryAccessor,
} from '../iaccessor.js';
import {
  ConcurrentInitError,
  isInittableAccessor,
  isMiddlewareAccessor,
  MiddlewareAccessor,
  runInCall,
} from './base.js';

/**
 * `isInitialized`/`isInitializing`(async)/`isInitializingSync` are mutually
 * exclusive by construction (entering one while another is active throws --
 * see `ConcurrentInitError`), so instead of three independently-mutable
 * fields that could in principle drift out of sync with each other, they're
 * all views onto one tagged-union state. `async` carries the in-flight
 * promise itself (needed so concurrent async callers coalesce onto the same
 * promise instead of racing); `idle`/`sync`/`done` carry no per-instance data
 * so they're shared singletons, not allocated per instance.
 */
type InitState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'async'; readonly promise: Promise<void> }
  | { readonly kind: 'sync' }
  | { readonly kind: 'done' };

const INIT_STATE_IDLE: InitState = { kind: 'idle' };
const INIT_STATE_SYNC: InitState = { kind: 'sync' };
const INIT_STATE_DONE: InitState = { kind: 'done' };

export abstract class InittableMiddlewareAccessor extends MiddlewareAccessor {
  private initState: InitState = INIT_STATE_IDLE;

  protected get isInitialized(): boolean {
    return this.initState.kind === 'done';
  }

  /** Marks this instance as already initialized (e.g. when resuming from hibernation). */
  public markInitialized(): void {
    this.initState = INIT_STATE_DONE;
  }

  /** Marks this instance as uninitialized / idle (e.g. after hibernation). */
  public markUninitialized(): void {
    this.initState = INIT_STATE_IDLE;
  }

  protected get isInitializing(): boolean {
    return this.initState.kind === 'async';
  }

  /** Sync twin of {@link isInitializing} -- there's nothing to await synchronously, so this is a plain reentrancy flag instead of a shared in-flight promise. */
  protected get isInitializingSync(): boolean {
    return this.initState.kind === 'sync';
  }

  protected abstract onInit(): Promise<void>;

  /** Sync twin of {@link onInit}. Every subclass that implements `onInit` must implement this too -- see each's own comment for how its logic maps to *Sync calls. */
  protected abstract onInitSync(): void;

  protected async onDeinit(): Promise<void> {}

  protected onDeinitSync(): void {}

  protected async initNext(): Promise<void> {
    let next: ISyncCallableMemoryAccessor = this.backend;
    while (isMiddlewareAccessor(next) && !isInittableAccessor(next)) {
      next = next.backend;
    }
    if (isInittableAccessor(next) && !next.isInitializing) {
      await next.init();
    }
  }

  protected initNextSync(): void {
    let next: ISyncCallableMemoryAccessor = this.backend;
    while (isMiddlewareAccessor(next) && !isInittableAccessor(next)) {
      next = next.backend;
    }
    if (isInittableAccessor(next) && !next.isInitializingSync) {
      next.initSync();
    }
  }

  protected async deinitNext(): Promise<void> {
    let next: ISyncCallableMemoryAccessor = this.backend;
    while (isMiddlewareAccessor(next) && !isInittableAccessor(next)) {
      next = next.backend;
    }
    if (isInittableAccessor(next)) {
      await next.deinit();
    } else {
      super.close();
    }
  }

  protected deinitNextSync(): void {
    let next: ISyncCallableMemoryAccessor = this.backend;
    while (isMiddlewareAccessor(next) && !isInittableAccessor(next)) {
      next = next.backend;
    }
    if (isInittableAccessor(next)) {
      next.deinitSync();
    } else {
      super.close();
    }
  }

  public async deinit(): Promise<void> {
    return runInCall(async () => {
      if (!this.isInitialized) return;
      try {
        await this.onDeinit();
      } finally {
        this.initState = INIT_STATE_IDLE;
        await this.deinitNext();
      }
    });
  }

  /** Sync twin of {@link deinit}. */
  public deinitSync(): void {
    return runInCall(() => {
      if (!this.isInitialized) return;
      try {
        this.onDeinitSync();
      } finally {
        this.initState = INIT_STATE_IDLE;
        this.deinitNextSync();
      }
    });
  }

  public override close(): void {
    this.deinit().catch(() => {});
  }

  public async init(): Promise<void> {
    return runInCall(async () => {
      if (this.initState.kind === 'done') return;
      if (this.initState.kind === 'async') return this.initState.promise;
      if (this.initState.kind === 'sync') {
        throw new ConcurrentInitError('async-during-sync');
      }

      let resolvePromise!: () => void;
      let rejectPromise!: (err: any) => void;
      const promise = new Promise<void>((resolve, reject) => {
        resolvePromise = resolve;
        rejectPromise = reject;
      });
      promise.catch(() => {});
      this.initState = { kind: 'async', promise };

      try {
        await this.initNext();

        await this.onInit();
        this.initState = INIT_STATE_DONE;
        resolvePromise();
      } catch (err) {
        this.initState = INIT_STATE_IDLE;
        rejectPromise(err);
        throw err;
      }
    });
  }

  /**
   * Sync twin of {@link init}. Whichever family (sync or async) a caller
   * happens to use first is the one that actually initializes the chain --
   * `readSync()`/`callSync()`/etc. call this the same way `read()`/`call()`
   * call `init()`, so neither family depends on the other having run first.
   * The `sync` state guards against reentrancy (e.g. `onInitSync()` itself
   * issuing a `this.root.*Sync()` call that would otherwise re-trigger
   * `initSync()` on the same instance). A sync caller can't `await` an
   * in-flight async promise, so if one is already running this throws
   * instead of racing it -- see {@link ConcurrentInitError}.
   */
  public initSync(): void {
    return runInCall(() => {
      if (this.initState.kind === 'done') return;
      if (this.initState.kind === 'sync') return;
      if (this.initState.kind === 'async') {
        throw new ConcurrentInitError('sync-during-async');
      }

      this.initState = INIT_STATE_SYNC;
      try {
        this.initNextSync();
        this.onInitSync();
        this.initState = INIT_STATE_DONE;
      } catch (err) {
        this.initState = INIT_STATE_IDLE;
        throw err;
      }
    });
  }

  override async read(
    address: AddressLike,
    size: number,
    offset = 0,
  ): Promise<Buffer> {
    return runInCall(async () => {
      if (!this.isInitializing) {
        await this.init();
      }
      return this.readAfterInit(address, size, offset);
    });
  }

  override async write(
    address: AddressLike,
    data: Buffer | Uint8Array,
    offset = 0,
  ): Promise<number> {
    return runInCall(async () => {
      if (!this.isInitializing) {
        await this.init();
      }
      return this.writeAfterInit(address, data, offset);
    });
  }

  override async alloc(
    size: number | any,
    address: AddressLike | null = null,
    protection?: any,
    allocationType?: any,
  ): Promise<AddressLike> {
    return runInCall(async () => {
      if (!this.isInitializing) {
        await this.init();
      }
      return this.allocAfterInit(size, address, protection, allocationType);
    });
  }

  override async free(
    address: AddressLike,
    size = 0,
    freeType?: any,
  ): Promise<boolean> {
    return runInCall(async () => {
      if (!this.isInitializing) {
        await this.init();
      }
      return this.freeAfterInit(address, size, freeType);
    });
  }

  override async protect(
    address: AddressLike,
    size: number,
    newProtect: any,
  ): Promise<number> {
    return runInCall(async () => {
      if (!this.isInitializing) {
        await this.init();
      }
      return this.protectAfterInit(address, size, newProtect);
    });
  }

  override async query(address: AddressLike): Promise<any> {
    return runInCall(async () => {
      if (!this.isInitializing) {
        await this.init();
      }
      return this.queryAfterInit(address);
    });
  }

  override async call(func: CFunction, ...args: any[]): Promise<CCallResult> {
    return runInCall(async () => {
      if (!this.isInitializing) {
        await this.init();
      }
      return this.callAfterInit(func, args);
    });
  }

  override async machineCode(machineCode: CMachineCode): Promise<number> {
    return runInCall(async () => {
      if (!this.isInitializing) {
        await this.init();
      }
      return this.machineCodeAfterInit(machineCode);
    });
  }

  override async allocNear(
    target: AddressLike,
    size: number,
    options?: AllocNearOptions,
  ): Promise<AddressLike> {
    return runInCall(async () => {
      if (!this.isInitializing) {
        await this.init();
      }
      return this.allocNearAfterInit(target, size, options);
    });
  }

  override readSync(address: AddressLike, size: number, offset = 0): Buffer {
    return runInCall(() => {
      if (!this.isInitializingSync) {
        this.initSync();
      }
      return this.readAfterInitSync(address, size, offset);
    });
  }

  override writeSync(
    address: AddressLike,
    data: Buffer | Uint8Array,
    offset = 0,
  ): number {
    return runInCall(() => {
      if (!this.isInitializingSync) {
        this.initSync();
      }
      return this.writeAfterInitSync(address, data, offset);
    });
  }

  override allocSync(
    size: number | any,
    address: AddressLike | null = null,
    protection?: any,
    allocationType?: any,
  ): AddressLike {
    return runInCall(() => {
      if (!this.isInitializingSync) {
        this.initSync();
      }
      return this.allocAfterInitSync(size, address, protection, allocationType);
    });
  }

  override freeSync(address: AddressLike, size = 0, freeType?: any): boolean {
    return runInCall(() => {
      if (!this.isInitializingSync) {
        this.initSync();
      }
      return this.freeAfterInitSync(address, size, freeType);
    });
  }

  override protectSync(
    address: AddressLike,
    size: number,
    newProtect: any,
  ): number {
    return runInCall(() => {
      if (!this.isInitializingSync) {
        this.initSync();
      }
      return this.protectAfterInitSync(address, size, newProtect);
    });
  }

  override querySync(address: AddressLike): any {
    return runInCall(() => {
      if (!this.isInitializingSync) {
        this.initSync();
      }
      return this.queryAfterInitSync(address);
    });
  }

  override callSync(func: CFunction, ...args: any[]): CCallResult {
    return runInCall(() => {
      if (!this.isInitializingSync) {
        this.initSync();
      }
      return this.callAfterInitSync(func, args);
    });
  }

  override machineCodeSync(machineCode: CMachineCode): number {
    return runInCall(() => {
      if (!this.isInitializingSync) {
        this.initSync();
      }
      return this.machineCodeAfterInitSync(machineCode);
    });
  }

  override allocNearSync(
    target: AddressLike,
    size: number,
    options?: AllocNearOptions,
  ): AddressLike {
    return runInCall(() => {
      if (!this.isInitializingSync) {
        this.initSync();
      }
      return this.allocNearAfterInitSync(target, size, options);
    });
  }

  protected async readAfterInit(
    address: AddressLike,
    size: number,
    offset = 0,
  ): Promise<Buffer> {
    return super.read(address, size, offset);
  }

  protected readAfterInitSync(
    address: AddressLike,
    size: number,
    offset = 0,
  ): Buffer {
    return super.readSync(address, size, offset);
  }

  protected async writeAfterInit(
    address: AddressLike,
    data: Buffer | Uint8Array,
    offset = 0,
  ): Promise<number> {
    return super.write(address, data, offset);
  }

  protected writeAfterInitSync(
    address: AddressLike,
    data: Buffer | Uint8Array,
    offset = 0,
  ): number {
    return super.writeSync(address, data, offset);
  }

  protected async allocAfterInit(
    size: number | any,
    address: AddressLike | null = null,
    protection?: any,
    allocationType?: any,
  ): Promise<AddressLike> {
    return super.alloc(size, address, protection, allocationType);
  }

  protected async allocNearAfterInit(
    target: AddressLike,
    size: number,
    options?: AllocNearOptions,
  ): Promise<AddressLike> {
    return super.allocNear(target, size, options);
  }

  protected allocNearAfterInitSync(
    target: AddressLike,
    size: number,
    options?: AllocNearOptions,
  ): AddressLike {
    return super.allocNearSync(target, size, options);
  }

  protected allocAfterInitSync(
    size: number | any,
    address: AddressLike | null = null,
    protection?: any,
    allocationType?: any,
  ): AddressLike {
    return super.allocSync(size, address, protection, allocationType);
  }

  protected async freeAfterInit(
    address: AddressLike,
    size = 0,
    freeType?: any,
  ): Promise<boolean> {
    return super.free(address, size, freeType);
  }

  protected freeAfterInitSync(
    address: AddressLike,
    size = 0,
    freeType?: any,
  ): boolean {
    return super.freeSync(address, size, freeType);
  }

  protected async protectAfterInit(
    address: AddressLike,
    size: number,
    newProtect: any,
  ): Promise<number> {
    return super.protect(address, size, newProtect);
  }

  protected protectAfterInitSync(
    address: AddressLike,
    size: number,
    newProtect: any,
  ): number {
    return super.protectSync(address, size, newProtect);
  }

  protected async queryAfterInit(address: AddressLike): Promise<any> {
    return super.query(address);
  }

  protected queryAfterInitSync(address: AddressLike): any {
    return super.querySync(address);
  }

  protected async callAfterInit(
    func: CFunction,
    args: any[],
  ): Promise<CCallResult> {
    return super.call(func, ...args);
  }

  protected callAfterInitSync(func: CFunction, args: any[]): CCallResult {
    return super.callSync(func, ...args);
  }

  protected async machineCodeAfterInit(
    machineCode: CMachineCode,
  ): Promise<number> {
    return super.machineCode(machineCode);
  }

  protected machineCodeAfterInitSync(machineCode: CMachineCode): number {
    return super.machineCodeSync(machineCode);
  }
}
