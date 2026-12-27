import {
  MiddlewareAccessor,
  type AddressLike,
  type CCallResult,
  type CFunction,
  type CMachineCode,
  type IMemoryAccessor,
  type MemoryBasicInformation,
  type MemoryFreeType,
  type MemoryProtection,
  type MemoryState,
  type NativeMemory,
  type Pattern,
} from 'bun-xffi';

/**
 * Thrown when an operation is attempted on a {@link LockableMiddlewareAccessor}
 * while it is locked (e.g. after a hooked thread has resumed out of its pipe
 * callback loop and is no longer waiting for commands).
 */
export class AccessorLockedError extends Error {
  public readonly reason?: string;

  constructor(reason?: string) {
    super(
      reason
        ? `Accessor is locked: ${reason}`
        : 'Accessor is locked (target thread is not currently active)',
    );
    this.name = 'AccessorLockedError';
    this.reason = reason;
  }
}

/**
 * Reusable gate middleware that blocks every memory and call operation while
 * locked, without destroying the wrapped accessor or losing its cached state
 * (`MachineCodePool`, `IndirectCallRedirector`, `onInit()` state, etc.).
 *
 * Typical use: keep one persistent `IndirectPipeCallHostAccessor` per hooked
 * thread ID — `unlock()` on `HIT`, `lock()` on `RESUME`.
 */
export class LockableMiddlewareAccessor extends MiddlewareAccessor {
  private _locked: boolean;
  private _reason?: string;

  constructor(
    backend: IMemoryAccessor,
    options: { locked?: boolean; reason?: string } = {},
  ) {
    super(
      backend as unknown as ConstructorParameters<typeof MiddlewareAccessor>[0],
      undefined as unknown as ConstructorParameters<
        typeof MiddlewareAccessor
      >[1],
    );
    this._locked = options.locked ?? false;
    this._reason = options.reason;
  }

  public get isLocked(): boolean {
    return this._locked;
  }

  public override get processId(): number {
    return this.backend.processId;
  }

  public lock(reason?: string): void {
    this._locked = true;
    this._reason = reason;
  }

  public unlock(): void {
    this._locked = false;
    this._reason = undefined;
  }

  private assertUnlocked(): void {
    if (this._locked) {
      throw new AccessorLockedError(this._reason);
    }
  }

  public override read(
    address: AddressLike,
    size: number,
    offset?: number,
  ): Promise<Buffer> {
    this.assertUnlocked();
    return this.backend.read(address, size, offset);
  }

  public override readSync(
    address: AddressLike,
    size: number,
    offset?: number,
  ): Buffer {
    this.assertUnlocked();
    return this.backend.readSync(address, size, offset);
  }

  public override write(
    address: AddressLike,
    data: Buffer | Uint8Array,
    offset?: number,
  ): Promise<number> {
    this.assertUnlocked();
    return this.backend.write(address, data, offset);
  }

  public override writeSync(
    address: AddressLike,
    data: Buffer | Uint8Array,
    offset?: number,
  ): number {
    this.assertUnlocked();
    return this.backend.writeSync(address, data, offset);
  }

  public override alloc(
    size: number,
    address?: AddressLike | null,
    protection?: MemoryProtection,
    allocationType?: MemoryState,
  ): Promise<AddressLike> {
    this.assertUnlocked();
    return this.backend.alloc(size, address, protection, allocationType);
  }

  public override allocSync(
    size: number,
    address?: AddressLike | null,
    protection?: MemoryProtection,
    allocationType?: MemoryState,
  ): AddressLike {
    this.assertUnlocked();
    return this.backend.allocSync(size, address, protection, allocationType);
  }

  public override free(
    address: AddressLike,
    size?: number,
    freeType?: MemoryFreeType,
  ): Promise<boolean> {
    this.assertUnlocked();
    return this.backend.free(address, size, freeType);
  }

  public override freeSync(
    address: AddressLike,
    size?: number,
    freeType?: MemoryFreeType,
  ): boolean {
    this.assertUnlocked();
    return this.backend.freeSync(address, size, freeType);
  }

  public override protect(
    address: AddressLike,
    size: number,
    newProtect: MemoryProtection,
  ): Promise<MemoryProtection> {
    this.assertUnlocked();
    return this.backend.protect(address, size, newProtect);
  }

  public override protectSync(
    address: AddressLike,
    size: number,
    newProtect: MemoryProtection,
  ): MemoryProtection {
    this.assertUnlocked();
    return this.backend.protectSync(address, size, newProtect);
  }

  public override query(address: AddressLike): Promise<MemoryBasicInformation> {
    this.assertUnlocked();
    return this.backend.query(address);
  }

  public override querySync(address: AddressLike): MemoryBasicInformation {
    this.assertUnlocked();
    return this.backend.querySync(address);
  }

  public override scan(
    address: AddressLike,
    size: number,
    pattern: Pattern | string,
  ): AsyncGenerator<NativeMemory> {
    this.assertUnlocked();
    return this.backend.scan(address, size, pattern);
  }

  public override scanSync(
    address: AddressLike,
    size: number,
    pattern: Pattern | string,
  ): Generator<NativeMemory> {
    this.assertUnlocked();
    return this.backend.scanSync(address, size, pattern);
  }

  public override call(
    func: CFunction,
    ...args: unknown[]
  ): Promise<CCallResult> {
    this.assertUnlocked();
    return this.backend.call(func, ...args);
  }

  public override callSync(func: CFunction, ...args: unknown[]): CCallResult {
    this.assertUnlocked();
    return this.backend.callSync(func, ...args);
  }

  public override machineCode(machineCode: CMachineCode): Promise<number> {
    this.assertUnlocked();
    return this.backend.machineCode(machineCode);
  }

  public override machineCodeSync(machineCode: CMachineCode): number {
    this.assertUnlocked();
    return this.backend.machineCodeSync(machineCode);
  }
}
