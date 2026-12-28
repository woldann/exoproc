import {
  type AddressLike,
  type AllocNearOptions,
  type CCallResult,
  type CFunction,
  type CMachineCode,
  HostAccessor,
  isInittableAccessor,
  type ICallableMemoryAccessor,
  type IHostAccessor,
  type IInittableAccessor,
  type IMiddlewareAccessor,
  NativeMemory,
  Pattern,
} from 'bun-xffi';

/**
 * HostAccessor that throws an error for all operations. Used as the default/unconfigured target for redirectors.
 */
export class ThrowingHostAccessor extends HostAccessor {
  constructor(processId: number, root?: IHostAccessor) {
    super(new ThrowingMemoryAccessor(processId), root);
  }
}

/**
 * A HostAccessor that forwards all operations to a dynamically changeable target HostAccessor.
 * If target is set to `this`, it delegates calls directly to its own backend (acting like a normal HostAccessor).
 */
export class RedirectorHostAccessor extends HostAccessor {
  private _target: IHostAccessor;

  constructor(processId: number, root?: IHostAccessor) {
    super(new ThrowingMemoryAccessor(processId), root);
    // Deliberately self-rooted (no `root` arg) rather than `this.root`: this
    // placeholder is never a real candidate, but constructing it with the
    // outer `root` would still run through `MiddlewareAccessor`'s
    // constructor -- which unconditionally calls `root.registerChild(this)`
    // -- and register the placeholder itself as a racer on a
    // `RacingHostAccessor` root. Since it always throws and never does real
    // work, it would "win" the race instantly, before any genuine candidate
    // could land.
    this._target = new ThrowingHostAccessor(processId);
  }

  get target(): IHostAccessor {
    return this._target;
  }

  set target(value: IHostAccessor) {
    this._target = value;
    this._processId = value.processId;
  }

  private getTarget(): IHostAccessor {
    return this._target;
  }

  override async read(
    address: AddressLike,
    size: number,
    offset = 0,
  ): Promise<Buffer> {
    const t = this.getTarget();
    if (t === this) {
      return super.read(address, size, offset);
    }
    return t.read(address, size, offset);
  }

  override async write(
    address: AddressLike,
    data: Buffer | Uint8Array,
    offset = 0,
  ): Promise<number> {
    const t = this.getTarget();
    if (t === this) {
      return super.write(address, data, offset);
    }
    return t.write(address, data, offset);
  }

  override async alloc(
    size: number | any,
    address: AddressLike | null = null,
    protection?: any,
    allocationType?: any,
  ): Promise<AddressLike> {
    const t = this.getTarget();
    if (t === this) {
      return super.alloc(size, address, protection, allocationType);
    }
    return t.alloc(size, address, protection, allocationType);
  }

  override async free(
    address: AddressLike,
    size = 0,
    freeType?: any,
  ): Promise<boolean> {
    const t = this.getTarget();
    if (t === this) {
      return super.free(address, size, freeType);
    }
    return t.free(address, size, freeType);
  }

  override async protect(
    address: AddressLike,
    size: number,
    newProtect: any,
  ): Promise<number> {
    const t = this.getTarget();
    if (t === this) {
      return super.protect(address, size, newProtect);
    }
    return t.protect(address, size, newProtect);
  }

  override async query(address: AddressLike): Promise<any> {
    const t = this.getTarget();
    if (t === this) {
      return super.query(address);
    }
    return t.query(address);
  }

  override async call(func: CFunction, ...args: any[]): Promise<CCallResult> {
    const t = this.getTarget();
    if (t === this) {
      return super.call(func, ...args);
    }
    return t.call(func, ...args);
  }

  override async machineCode(machineCode: CMachineCode): Promise<number> {
    const t = this.getTarget();
    if (t === this) {
      return super.machineCode(machineCode);
    }
    return t.machineCode(machineCode);
  }

  override async *scan(
    address: AddressLike,
    size: number,
    pattern: Pattern | string,
  ): AsyncGenerator<NativeMemory> {
    const t = this.getTarget();
    if (t === this) {
      yield* super.scan(address, size, pattern);
    } else {
      yield* t.scan(address, size, pattern);
    }
  }

  override close(): void {
    if (this._target && this._target !== this) {
      this._target.close();
    }
  }

  protected override async onInit(): Promise<void> {
    // No-op. The target is initialized separately.
  }

  /**
   * Mirrors the `close()` override above for the async lifecycle: every op
   * (read/write/call/...) routes to `target` once it's no longer `this`, so
   * `deinit()` must too. Without this, the inherited `deinitNext()` (from
   * `InittableMiddlewareAccessor`) walks `this.backend` -- which for a
   * subclass like `NThreadRaceAccessor` stays pointed at its own
   * placeholder `ThrowingMemoryAccessor` forever (only `target` ever gets
   * reassigned to the winner, per `RedirectorHostAccessor`'s whole design;
   * see its class doc comment) -- so the real accessor `target` resolved to
   * would never actually get deinited, leaving its underlying resource
   * (e.g. a hijacked thread) permanently stuck.
   *
   * Deliberately excludes `t === this.root`: `BootstrapHostAccessor.onInit()`
   * itself resolves `target` to `this.root` once its own backend has landed
   * -- that's a hand-off back to whatever *contains* this accessor (e.g. a
   * per-candidate `BootstrapHostAccessor` inside `NThreadRaceAccessor`
   * resolves to the race accessor itself), not a distinct resource this
   * accessor now owns. Cascading `deinit()` there would tear down the
   * container (and everything else riding on it, e.g. the actual race
   * winner) from a single losing candidate's own cleanup.
   */
  protected override async onDeinit(): Promise<void> {
    const t = this.getTarget();
    if (t !== this && t !== this.root && isInittableAccessor(t)) {
      await t.deinit();
    }
  }
}

/**
 * A minimal `RedirectorHostAccessor` mixin meant to be *extended*, not used
 * directly -- its only job is giving a subclass (e.g. `NThreadRaceAccessor`)
 * two things for free: automatic candidate collection, and a `race()` helper
 * to actually run the race once the subclass's own `onInit()` decides it's
 * time. `target` (inherited) is left for the subclass to set to the winner
 * however makes sense for it -- this class never touches it itself.
 *
 * Candidates are never added explicitly -- every `MiddlewareAccessor`'s
 * constructor calls `root.registerChild(this)` (a no-op on every other
 * `IHostAccessor`; see its doc comment), so simply constructing a candidate
 * with a `RacingHostAccessor` (sub)instance as its `root` is enough to enter
 * it into the race.
 *
 * Deliberately knows nothing about *why* a caller is racing candidates -- no
 * `NThread`, no `AbortController`, no timeout, no `AsyncLocalStorage`; a
 * caller that needs to cancel the losers does so itself, by extending this
 * class and overriding `releaseLoser`, and a caller whose candidates need
 * per-candidate context threaded through their own `init()` (e.g.
 * `NThreadRaceAccessor`, whose candidates all share one root and need
 * `root.call()` to resolve back to *this specific* candidate while racing)
 * does so by overriding `startRacer` -- kept as a single, narrow extension
 * point instead of baking any particular mechanism (like
 * `AsyncLocalStorage`) into this generic base.
 */
export class RacingHostAccessor extends RedirectorHostAccessor {
  protected readonly racers: IInittableAccessor[] = [];

  override registerChild(child: IMiddlewareAccessor): void {
    // Can fire before our own field initializers run: RedirectorHostAccessor's
    // constructor builds a placeholder `new ThrowingHostAccessor(processId,
    // this.root)`, and `this.root` is this very instance (self-rooted, still
    // mid-construction) when nothing else was passed as `root` -- `this.racers`
    // isn't assigned yet at that point. Harmless to skip: real candidates
    // always register later, from a subclass's own constructor body, which
    // only runs after every `super()` call (and therefore every field
    // initializer) has completed.
    if (!this.racers || !isInittableAccessor(child)) return;
    this.racers.push(child);
  }

  /**
   * Launches one racer's `init()`. Overridable so a subclass can wrap the
   * call with its own per-candidate context (see `NThreadRaceAccessor`,
   * which threads an `AsyncLocalStorage` context through this so its shared
   * root's `call()` can resolve back to whichever candidate is currently
   * bootstrapping) without this base class needing to know why.
   */
  protected startRacer(racer: IInittableAccessor): Promise<void> {
    return racer.init();
  }

  /**
   * Races every registered racer's `init()` and returns whichever settles
   * first; every other racer gets {@link releaseLoser}'d. Doesn't touch
   * `target` itself -- callers (a subclass's own `onInit()` override)
   * decide what to do with the winner.
   */
  protected async race(): Promise<IInittableAccessor> {
    if (this.racers.length === 0) {
      throw new Error('RacingHostAccessor: no racers registered to race');
    }
    const attempts = this.racers.map((racer) => ({
      racer,
      settled: this.startRacer(racer),
    }));
    let winner: IInittableAccessor;
    try {
      winner = await Promise.any(
        attempts.map((a) => a.settled.then(() => a.racer)),
      );
    } catch (err) {
      throw new Error(
        `RacingHostAccessor: none of ${attempts.length} racer(s) could be initialized`,
        { cause: err },
      );
    }
    for (const a of attempts) {
      if (a.racer === winner) continue;
      this.releaseLoser(a.racer, a.settled);
    }
    return winner;
  }

  /**
   * Called once per losing racer, right after a winner is picked. Default:
   * deinit it once (if) its own `init()` eventually settles -- `deinit()` is
   * a no-op for one that never finished or that already failed. Subclasses
   * (e.g. `NThreadRaceAccessor`) can override this to *also* cancel an
   * in-flight racer immediately, instead of only cleaning up after the fact.
   */
  protected releaseLoser(
    racer: IInittableAccessor,
    settled: Promise<void>,
  ): void {
    settled.then(() => racer.deinit().catch(() => {})).catch(() => {});
  }
}

/**
 * BootstrapHostAccessor is a specialized RedirectorHostAccessor designed to resolve circular dependencies
 * during the initialization of decorator/middleware chains.
 * It acts as a temporary root, redirecting calls to itself (direct backend execution)
 * during initialization, and then automatically switches to the actual root once its backend is initialized.
 */
export class BootstrapHostAccessor extends RedirectorHostAccessor {
  constructor(processId: number, root: IHostAccessor) {
    super(processId, root);
    this.target = this;
  }

  protected override async onInit(): Promise<void> {
    await this.initNext();
    this.target = this.root;
  }

  protected override async onDeinit(): Promise<void> {
    this.target = this;
  }
}

/**
 * Dead-end fallback accessor that throws an error for every single memory operation.
 * Used as a strict base definition or safety guard for middleware accessor pipelines
 * to ensure unsupported operations are explicitly caught rather than silently ignored.
 */
export class ThrowingMemoryAccessor implements ICallableMemoryAccessor {
  public readonly isLocal = false;
  public readonly processId: number;

  constructor(processId: number) {
    this.processId = processId;
  }

  private throwError(method: string): never {
    throw new Error(
      `ThrowingMemoryAccessor: '${method}' is not implemented or permitted.`,
    );
  }

  enableDebug(): void {}
  disableDebug(): void {}

  async read(
    _address: AddressLike,
    _size: number,
    _offset = 0,
  ): Promise<Buffer> {
    this.throwError('read');
  }

  async write(
    _address: AddressLike,
    _data: Buffer | Uint8Array,
    _offset = 0,
  ): Promise<number> {
    this.throwError('write');
  }

  async alloc(
    _size: number,
    _address: AddressLike | null = null,
    _protection?: any,
    _allocationType?: any,
  ): Promise<AddressLike> {
    this.throwError('alloc');
  }

  async allocNear(
    _target: AddressLike,
    _size: number,
    _options?: AllocNearOptions,
  ): Promise<AddressLike> {
    this.throwError('allocNear');
  }

  async free(
    _address: AddressLike,
    _size = 0,
    _freeType?: any,
  ): Promise<boolean> {
    this.throwError('free');
  }

  async protect(
    _address: AddressLike,
    _size: number,
    _newProtect: any,
  ): Promise<number> {
    this.throwError('protect');
  }

  async query(_address: AddressLike): Promise<any> {
    this.throwError('query');
  }

  async call(_func: CFunction, ..._args: any[]): Promise<CCallResult> {
    this.throwError('call');
  }

  // eslint-disable-next-line require-yield
  async *scan(
    _address: AddressLike,
    _size: number,
    _pattern: Pattern | string,
  ): AsyncGenerator<NativeMemory> {
    this.throwError('scan');
  }

  async readInt8(_address: AddressLike, _offset = 0): Promise<number> {
    this.throwError('readInt8');
  }
  async readUInt8(_address: AddressLike, _offset = 0): Promise<number> {
    this.throwError('readUInt8');
  }
  async readInt16(_address: AddressLike, _offset = 0): Promise<number> {
    this.throwError('readInt16');
  }
  async readUInt16(_address: AddressLike, _offset = 0): Promise<number> {
    this.throwError('readUInt16');
  }
  async readInt32(_address: AddressLike, _offset = 0): Promise<number> {
    this.throwError('readInt32');
  }
  async readUInt32(_address: AddressLike, _offset = 0): Promise<number> {
    this.throwError('readUInt32');
  }
  async readInt64(_address: AddressLike, _offset = 0): Promise<bigint> {
    this.throwError('readInt64');
  }
  async readUInt64(_address: AddressLike, _offset = 0): Promise<bigint> {
    this.throwError('readUInt64');
  }
  async readFloat(_address: AddressLike, _offset = 0): Promise<number> {
    this.throwError('readFloat');
  }
  async readDouble(_address: AddressLike, _offset = 0): Promise<number> {
    this.throwError('readDouble');
  }
  async readPointer(_address: AddressLike, _offset = 0): Promise<number> {
    this.throwError('readPointer');
  }

  async writeInt8(
    _address: AddressLike,
    _value: number,
    _offset = 0,
  ): Promise<number> {
    this.throwError('writeInt8');
  }
  async writeUInt8(
    _address: AddressLike,
    _value: number,
    _offset = 0,
  ): Promise<number> {
    this.throwError('writeUInt8');
  }
  async writeInt16(
    _address: AddressLike,
    _value: number,
    _offset = 0,
  ): Promise<number> {
    this.throwError('writeInt16');
  }
  async writeUInt16(
    _address: AddressLike,
    _value: number,
    _offset = 0,
  ): Promise<number> {
    this.throwError('writeUInt16');
  }
  async writeInt32(
    _address: AddressLike,
    _value: number,
    _offset = 0,
  ): Promise<number> {
    this.throwError('writeInt32');
  }
  async writeUInt32(
    _address: AddressLike,
    _value: number,
    _offset = 0,
  ): Promise<number> {
    this.throwError('writeUInt32');
  }
  async writeInt64(
    _address: AddressLike,
    _value: bigint | number,
    _offset = 0,
  ): Promise<number> {
    this.throwError('writeInt64');
  }
  async writeUInt64(
    _address: AddressLike,
    _value: bigint | number,
    _offset = 0,
  ): Promise<number> {
    this.throwError('writeUInt64');
  }
  async writeFloat(
    _address: AddressLike,
    _value: number,
    _offset = 0,
  ): Promise<number> {
    this.throwError('writeFloat');
  }
  async writeDouble(
    _address: AddressLike,
    _value: number,
    _offset = 0,
  ): Promise<number> {
    this.throwError('writeDouble');
  }
  async writePointer(
    _address: AddressLike,
    _value: number | bigint,
    _offset = 0,
  ): Promise<number> {
    this.throwError('writePointer');
  }

  async machineCode(_machineCode: CMachineCode): Promise<number> {
    this.throwError('machineCode');
  }
}
