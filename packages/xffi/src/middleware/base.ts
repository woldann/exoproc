import { type AddressLike, NativeMemory } from '../pointer.js';
import { AbstractMemoryAccessor } from '../accessor/index.js';
import type {
  AllocNearOptions,
  ICallableMemoryAccessor,
} from '../iaccessor.js';
import type { CFunction } from '../cfunction.js';
import type { CMachineCode } from '../cmachinecode.js';
import type { IStructArena } from '../struct/arena.js';
import type { CCallResult } from '../types.js';
import type { Pattern } from '../win/scanner.js';
import { executeInCall, getActiveContext } from '../runner-context.js';
import * as debug from '../debug-helper.js';

export function runInCall<T>(fn: () => T): T {
  const ctx = getActiveContext();
  if (ctx && !ctx.inCall) {
    return executeInCall(ctx, fn);
  }
  return fn();
}

/**
 * Minimal surface `MiddlewareAccessor`/`InittableMiddlewareAccessor` (and
 * `DebugMemoryAccessor`) need from a `root` accessor.
 */
export interface IHostAccessor extends ICallableMemoryAccessor {
  close(): void;
  registerChild(child: IMiddlewareAccessor): void;
}

/**
 * Structural counterpart to `MiddlewareAccessor`, used instead of
 * `instanceof MiddlewareAccessor` for chain-walking across package boundaries.
 */
export interface IMiddlewareAccessor extends ICallableMemoryAccessor {
  backend: ICallableMemoryAccessor;
  readonly root: IHostAccessor;
}

export function isMiddlewareAccessor(obj: unknown): obj is IMiddlewareAccessor {
  return (
    !!obj &&
    typeof obj === 'object' &&
    'backend' in obj &&
    'root' in obj &&
    typeof (obj as { call?: unknown }).call === 'function' &&
    typeof (obj as { read?: unknown }).read === 'function'
  );
}

/** Structural counterpart to `InittableMiddlewareAccessor`. */
export interface IInittableAccessor extends IMiddlewareAccessor {
  readonly isInitializing: boolean;
  init(): Promise<void>;
  deinit(): Promise<void>;
}

export function isInittableAccessor(obj: unknown): obj is IInittableAccessor {
  return (
    isMiddlewareAccessor(obj) &&
    typeof (obj as { init?: unknown }).init === 'function' &&
    typeof (obj as { deinit?: unknown }).deinit === 'function'
  );
}

export class MiddlewareAccessor
  extends AbstractMemoryAccessor
  implements ICallableMemoryAccessor
{
  public backend: ICallableMemoryAccessor;
  public readonly root: IHostAccessor;

  override get processId(): number {
    if ((this.root as any) === this) {
      return this._processId;
    }
    return this.root.processId;
  }

  constructor(backend: ICallableMemoryAccessor, root: IHostAccessor) {
    let b: ICallableMemoryAccessor = backend;
    while (isMiddlewareAccessor(b)) {
      b = b.backend;
    }
    const pid = b ? b.processId : backend.processId;
    super(pid);
    this.backend = backend;
    this.root = root;
    if (root) root.registerChild(this);
  }

  override enableDebug(): void {
    if (!(this.backend instanceof DebugMemoryAccessor)) {
      this.backend = new DebugMemoryAccessor(this.backend, this.root);
    }
  }

  override disableDebug(): void {
    if (this.backend instanceof DebugMemoryAccessor) {
      this.backend = this.backend.backend;
    }
  }

  override async read(
    address: AddressLike,
    size: number,
    offset = 0,
  ): Promise<Buffer> {
    return this.backend.read(address, size, offset);
  }

  override async write(
    address: AddressLike,
    data: Buffer | Uint8Array,
    offset = 0,
  ): Promise<number> {
    return this.backend.write(address, data, offset);
  }

  override async alloc(
    size: number | any,
    address: AddressLike | null = null,
    protection?: any,
    allocationType?: any,
  ): Promise<AddressLike> {
    return this.backend.alloc(size, address, protection, allocationType);
  }

  override async allocNear(
    target: AddressLike,
    size: number,
    options?: AllocNearOptions,
  ): Promise<AddressLike> {
    return this.backend.allocNear(target, size, options);
  }

  override async free(
    address: AddressLike,
    size = 0,
    freeType?: any,
  ): Promise<boolean> {
    return this.backend.free(address, size, freeType);
  }

  override async protect(
    address: AddressLike,
    size: number,
    newProtect: any,
  ): Promise<number> {
    return this.backend.protect(address, size, newProtect);
  }

  override async query(address: AddressLike): Promise<any> {
    return this.backend.query(address);
  }

  override async machineCode(machineCode: CMachineCode): Promise<number> {
    return this.backend.machineCode(machineCode);
  }

  getStructArena(): IStructArena | undefined {
    return this.backend.getStructArena?.();
  }

  async ensureStructArena(): Promise<IStructArena | undefined> {
    return this.backend.ensureStructArena?.();
  }

  override async *scan(
    address: AddressLike,
    size: number,
    pattern: Pattern | string,
  ): AsyncGenerator<NativeMemory> {
    yield* this.backend.scan(address, size, pattern);
  }

  close(): void {
    if (typeof (this.backend as any).close === 'function') {
      (this.backend as any).close();
    }
  }

  async call(func: CFunction, ...args: any[]): Promise<CCallResult> {
    if (
      typeof (func as any).shouldCloneForAccessor === 'function' &&
      (func as any).shouldCloneForAccessor(this)
    ) {
      const addr = await this.machineCode(func as any);
      func = (func as any).cloneForAddress(addr);
    }
    return this.backend.call(func, ...args);
  }
}

export class DebugMemoryAccessor extends MiddlewareAccessor {
  constructor(backend: ICallableMemoryAccessor, root: IHostAccessor) {
    super(backend, root);
    if (backend) {
      let curr: any = backend;
      while (curr) {
        if (
          typeof curr.enableDebug === 'function' &&
          curr !== this &&
          !(curr instanceof DebugMemoryAccessor)
        ) {
          try {
            if (
              Object.prototype.hasOwnProperty.call(curr, 'enableDebug') ||
              !curr.constructor.prototype.enableDebug
            ) {
              curr.enableDebug();
            }
          } catch {
            /* ignore enableDebug errors */
          }
        }
        if ('debug' in curr) {
          try {
            curr.debug = true;
          } catch {
            /* ignore debug assignment errors */
          }
        }
        curr = curr.backend;
      }
    }
  }

  override async read(address: any, size: number, offset = 0): Promise<Buffer> {
    return debug.debugRead(
      this.backend.constructor.name,
      address,
      size,
      offset,
      () => this.backend.read(address, size, offset),
    );
  }

  override async write(
    address: any,
    data: Buffer | Uint8Array,
    offset = 0,
  ): Promise<number> {
    return debug.debugWrite(
      this.backend.constructor.name,
      address,
      data,
      offset,
      () => this.backend.write(address, data, offset),
    );
  }

  override async alloc(
    size: number,
    address: any = null,
    protection?: any,
    allocationType?: any,
  ): Promise<any> {
    return debug.debugAlloc(
      this.backend.constructor.name,
      size,
      address,
      protection,
      allocationType,
      () => this.backend.alloc(size, address, protection, allocationType),
    );
  }

  override async free(
    address: any,
    size = 0,
    freeType?: any,
  ): Promise<boolean> {
    return debug.debugFree(
      this.backend.constructor.name,
      address,
      size,
      freeType,
      () => this.backend.free(address, size, freeType),
    );
  }

  override async call(func: any, ...args: any[]): Promise<any> {
    return debug.debugCall(this.backend.constructor.name, func, args, () =>
      this.backend.call(func, ...args),
    );
  }

  override async protect(
    address: any,
    size: number,
    newProtect: any,
  ): Promise<any> {
    return debug.debugProtect(
      this.backend.constructor.name,
      address,
      size,
      newProtect,
      () => this.backend.protect(address, size, newProtect),
    );
  }

  override async query(address: any): Promise<any> {
    return debug.debugQuery(this.backend.constructor.name, address, () =>
      this.backend.query(address),
    );
  }

  override async machineCode(machineCode: CMachineCode): Promise<number> {
    return debug.debugMachineCode(
      this.backend.constructor.name,
      machineCode.size,
      () => this.backend.machineCode(machineCode),
    );
  }

  override async *scan(
    address: any,
    size: number,
    pattern: any,
  ): AsyncGenerator<NativeMemory> {
    yield* debug.debugScan(
      this.backend.constructor.name,
      address,
      size,
      pattern,
      () => this.backend.scan(address, size, pattern),
    );
  }
}
