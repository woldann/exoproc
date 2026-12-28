import type { AddressLike } from '../pointer.js';
import type { CFunction } from '../cfunction.js';
import type { CMachineCode } from '../cmachinecode.js';
import type { CCallResult } from '../types.js';
import type {
  AllocNearOptions,
  ICallableMemoryAccessor,
} from '../iaccessor.js';
import {
  isInittableAccessor,
  isMiddlewareAccessor,
  MiddlewareAccessor,
  runInCall,
} from './base.js';

type InitState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'async'; readonly promise: Promise<void> }
  | { readonly kind: 'done' };

const INIT_STATE_IDLE: InitState = { kind: 'idle' };
const INIT_STATE_DONE: InitState = { kind: 'done' };

export abstract class InittableMiddlewareAccessor extends MiddlewareAccessor {
  private initState: InitState = INIT_STATE_IDLE;

  protected get isInitialized(): boolean {
    return this.initState.kind === 'done';
  }

  public markInitialized(): void {
    this.initState = INIT_STATE_DONE;
  }

  public markUninitialized(): void {
    this.initState = INIT_STATE_IDLE;
  }

  protected get isInitializing(): boolean {
    return this.initState.kind === 'async';
  }

  protected abstract onInit(): Promise<void>;

  protected async onDeinit(): Promise<void> {}

  protected async initNext(): Promise<void> {
    let next: ICallableMemoryAccessor = this.backend;
    while (isMiddlewareAccessor(next) && !isInittableAccessor(next)) {
      next = next.backend;
    }
    if (isInittableAccessor(next) && !next.isInitializing) {
      await next.init();
    }
  }

  protected async deinitNext(): Promise<void> {
    let next: ICallableMemoryAccessor = this.backend;
    while (isMiddlewareAccessor(next) && !isInittableAccessor(next)) {
      next = next.backend;
    }
    if (isInittableAccessor(next)) {
      await next.deinit();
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

  public override close(): void {
    this.deinit().catch(() => {});
  }

  public async init(): Promise<void> {
    return runInCall(async () => {
      if (this.initState.kind === 'done') return;
      if (this.initState.kind === 'async') return this.initState.promise;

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

  protected async readAfterInit(
    address: AddressLike,
    size: number,
    offset = 0,
  ): Promise<Buffer> {
    return super.read(address, size, offset);
  }

  protected async writeAfterInit(
    address: AddressLike,
    data: Buffer | Uint8Array,
    offset = 0,
  ): Promise<number> {
    return super.write(address, data, offset);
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

  protected async freeAfterInit(
    address: AddressLike,
    size = 0,
    freeType?: any,
  ): Promise<boolean> {
    return super.free(address, size, freeType);
  }

  protected async protectAfterInit(
    address: AddressLike,
    size: number,
    newProtect: any,
  ): Promise<number> {
    return super.protect(address, size, newProtect);
  }

  protected async queryAfterInit(address: AddressLike): Promise<any> {
    return super.query(address);
  }

  protected async callAfterInit(
    func: CFunction,
    args: any[],
  ): Promise<CCallResult> {
    return super.call(func, ...args);
  }

  protected async machineCodeAfterInit(
    machineCode: CMachineCode,
  ): Promise<number> {
    return super.machineCode(machineCode);
  }
}
