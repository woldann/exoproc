import { AddressAccessMap, globalAddressAccess } from 'exoproc-utils';
import {
  createCFunction,
  createPendingMachineCode,
  MemoryFreeType,
  MemoryProtection,
  normalizeType,
  resolveAddress,
  type AddressLike,
  type CMachineCode,
  type CTypeOrString,
  type ICallableMemoryAccessor,
  type Stub,
} from 'bun-xffi';
import { isWithinRel32 } from './linking.js';
import type {
  EnsureThunkOptions,
  InstalledThunk,
  RegisterPreboundOptions,
  ThunkDef,
  ThunkGadgetResolver,
  ThunkHandle,
  ThunkImportResolver,
  ThunkKind,
  ThunkMemoryAdapter,
  ThunkRegistryStats,
} from './types.js';

interface ThunkEntry {
  readonly storageKey: string;
  readonly logicalKey: string;
  readonly kind: ThunkKind;
  readonly address: bigint;
  readonly size: number;
  readonly prebound: boolean;
  readonly depStorageKeys: string[];
  refCount: number;
}

function toBigIntAddress(addr: AddressLike | bigint): bigint {
  return typeof addr === 'bigint' ? addr : BigInt(resolveAddress(addr));
}

function byteHexKey(bytes: readonly number[] | Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

/**
 * Per-target-process gadget & thunk registry.
 *
 * - Stores prebound system-DLL gadgets (`registerPrebound` / `registerStub`)
 *   with zero remote allocation.
 * - Deduplicates uploaded thunks by semantic key (and concurrent in-flight
 *   installations via promise sharing).
 * - Resolves `requires` dependencies recursively and maintains `refCount` so
 *   shared dependencies are never freed while a caller still references them.
 * - Honors optional `near` (±2GB) constraints for `rel32` jumps/calls.
 */
export interface ThunkRegistryOptions {
  /** Target process ID used to scope entries in the shared `AddressAccessMap`. */
  readonly processId?: number;
  /** Optional custom `AddressAccessMap` (defaults to `globalAddressAccess`). */
  readonly accessMap?: AddressAccessMap<unknown>;
}

/**
 * Registers a gadget residing inside a specific DLL/module (e.g. `'user32.dll'`,
 * `'kernel32.dll'`). Only PIDs verified to have that module loaded will reuse
 * it — preventing crashes in processes where that DLL is absent.
 */
export function registerModulePrebound(
  key: string,
  address: AddressLike | bigint,
  moduleName: string,
  accessMap: AddressAccessMap<unknown> = globalAddressAccess,
): void {
  accessMap.grantModule(key, toBigIntAddress(address), moduleName);
}

/**
 * Registers a system-DLL gadget as globally accessible across every process ID.
 * Prefer `registerModulePrebound(...)` unless the module is guaranteed loaded
 * in every target process.
 */
export function registerGlobalPrebound(
  key: string,
  address: AddressLike | bigint,
  accessMap: AddressAccessMap<unknown> = globalAddressAccess,
): void {
  accessMap.grantGlobal(key, toBigIntAddress(address));
}

export class ThunkRegistry {
  private readonly entries = new Map<string, ThunkEntry>();
  private readonly logicalIndex = new Map<string, string[]>();
  private readonly inFlight = new Map<string, Promise<ThunkEntry>>();
  private readonly gadgetResolvers: ThunkGadgetResolver[] = [];
  private readonly importResolvers: ThunkImportResolver[] = [];
  public readonly processId?: number;
  public readonly accessMap: AddressAccessMap<unknown>;

  constructor(
    private memory: ThunkMemoryAdapter,
    options: ThunkRegistryOptions = {},
  ) {
    this.processId = options.processId;
    this.accessMap = options.accessMap ?? globalAddressAccess;
  }

  /** Replaces the backing memory adapter (e.g. after detaching and re-attaching a session). */
  public rebindMemory(memory: ThunkMemoryAdapter): void {
    this.memory = memory;
  }

  /**
   * Registers an automatic gadget resolver (e.g. a system-DLL `Stub` scanner).
   * Consulted during `ensure()`/`load()` before allocating memory so existing
   * gadgets are cached with zero remote allocation.
   */
  public useResolver(resolver: ThunkGadgetResolver): this {
    if (!this.gadgetResolvers.includes(resolver)) {
      this.gadgetResolvers.push(resolver);
    }
    return this;
  }

  /**
   * Appends a resolver for `t.import('module!Symbol')` slots (non-clobbering:
   * multiple resolvers are queried in registration order).
   */
  public useImportResolver(resolver: ThunkImportResolver): this {
    if (!this.importResolvers.includes(resolver)) {
      this.importResolvers.push(resolver);
    }
    return this;
  }

  /**
   * Registers an already-resident address (for example a system-DLL gadget
   * discovered by `bun-xffi`'s `Stub` scanner). Prebound entries consume zero
   * remote allocation and are never passed to `memory.free()`.
   */
  public registerPrebound(
    key: string,
    address: AddressLike | bigint,
    options: RegisterPreboundOptions = {},
  ): ThunkEntry {
    const resolved = toBigIntAddress(address);
    const existing = this.entries.get(key);
    if (existing) {
      if (existing.address !== resolved) {
        throw new Error(
          `Thunk "${key}" is already registered at 0x${existing.address.toString(16)}, cannot rebind to 0x${resolved.toString(16)}`,
        );
      }
      return existing;
    }

    const entry: ThunkEntry = {
      storageKey: key,
      logicalKey: key,
      kind: options.kind ?? 'terminal',
      address: resolved,
      size: options.size ?? 0,
      prebound: true,
      depStorageKeys: [],
      refCount: 0,
    };
    this.recordEntry(entry);
    return entry;
  }

  /** Convenience helper for registering a `bun-xffi` system-DLL `Stub`. */
  public registerStub(
    key: string,
    stub: Stub,
    kind: ThunkKind = 'terminal',
  ): ThunkEntry {
    return this.registerPrebound(key, BigInt(stub.address), {
      kind,
      size: stub.bytes.length,
    });
  }

  public has(key: string): boolean {
    if ((this.logicalIndex.get(key)?.length ?? 0) > 0) return true;
    return (
      this.processId !== undefined &&
      this.accessMap.find(key, this.processId) !== undefined
    );
  }

  /**
   * Returns a registered address for `key`. When `near` is specified, only an
   * entry reachable within ±2GB is returned.
   */
  public getAddress(
    key: string,
    near?: AddressLike | bigint,
  ): bigint | undefined {
    const nearAddr = near !== undefined ? toBigIntAddress(near) : undefined;
    const hit = this.findMatchingEntry(key, nearAddr);
    if (hit) return hit.address;
    if (this.processId !== undefined) {
      const shared = this.accessMap.find(
        key,
        this.processId,
        nearAddr !== undefined
          ? (e) => isWithinRel32(nearAddr, e.address)
          : undefined,
      );
      if (shared) return shared.address;
    }
    return undefined;
  }

  public stats(): ThunkRegistryStats {
    let prebound = 0;
    let allocated = 0;
    let totalAllocatedBytes = 0;
    for (const entry of this.entries.values()) {
      if (entry.prebound) {
        prebound++;
      } else {
        allocated++;
        totalAllocatedBytes += entry.size;
      }
    }
    return {
      total: this.entries.size,
      prebound,
      allocated,
      inFlight: this.inFlight.size,
      totalAllocatedBytes,
    };
  }

  /**
   * Ensures `def` (and all transitive `requires`) is resident in the target
   * process, returning a retained handle whose `release()` decrements counts
   * and frees unreferenced allocations safely.
   */
  public async ensure(
    def: ThunkDef,
    options: EnsureThunkOptions = {},
  ): Promise<ThunkHandle> {
    const nearAddr =
      options.near !== undefined ? toBigIntAddress(options.near) : undefined;
    const retain = options.retain ?? true;
    const importOverrides = new Map<string, bigint>();
    if (options.imports) {
      for (const [k, v] of Object.entries(options.imports)) {
        importOverrides.set(k, toBigIntAddress(v));
      }
    }
    const entry = await this.ensureEntry(
      def,
      nearAddr,
      new Set(),
      importOverrides,
    );
    if (retain) {
      entry.refCount++;
    }
    return this.createHandle(entry, retain);
  }

  /** Ergonomic alias for `ensure()`. */
  public load(
    def: ThunkDef,
    options: EnsureThunkOptions = {},
  ): Promise<ThunkHandle> {
    return this.ensure(def, options);
  }

  /**
   * Frees every non-prebound thunk currently tracked by this registry,
   * regardless of remaining refCounts (e.g. during accessor teardown).
   */
  public async dispose(): Promise<void> {
    const owned = Array.from(this.entries.values()).filter((e) => !e.prebound);
    this.entries.clear();
    this.logicalIndex.clear();
    this.inFlight.clear();
    for (const entry of owned.reverse()) {
      if (this.processId !== undefined) {
        this.accessMap.revoke(entry.logicalKey, entry.address, this.processId);
      }
      await this.memory.free(entry.address);
    }
  }

  private createHandle(entry: ThunkEntry, retained: boolean): ThunkHandle {
    let released = !retained;
    const registry = this;
    return {
      key: entry.logicalKey,
      kind: entry.kind,
      address: entry.address,
      size: entry.size,
      prebound: entry.prebound,
      get released(): boolean {
        return released;
      },
      async release(): Promise<void> {
        if (released) return;
        released = true;
        await registry.releaseEntry(entry.storageKey);
      },
    };
  }

  private findMatchingEntry(
    logicalKey: string,
    near?: bigint,
  ): ThunkEntry | undefined {
    const keys = this.logicalIndex.get(logicalKey);
    if (!keys) return undefined;
    for (const storageKey of keys) {
      const entry = this.entries.get(storageKey);
      if (!entry) continue;
      if (near === undefined || isWithinRel32(near, entry.address)) {
        return entry;
      }
    }
    return undefined;
  }

  private recordEntry(entry: ThunkEntry): void {
    this.entries.set(entry.storageKey, entry);
    let bucket = this.logicalIndex.get(entry.logicalKey);
    if (!bucket) {
      bucket = [];
      this.logicalIndex.set(entry.logicalKey, bucket);
    }
    if (!bucket.includes(entry.storageKey)) {
      bucket.push(entry.storageKey);
    }
  }

  private removeEntryRecord(entry: ThunkEntry): void {
    this.entries.delete(entry.storageKey);
    if (this.processId !== undefined && !entry.prebound) {
      this.accessMap.revoke(entry.logicalKey, entry.address, this.processId);
    }
    const bucket = this.logicalIndex.get(entry.logicalKey);
    if (!bucket) return;
    const idx = bucket.indexOf(entry.storageKey);
    if (idx !== -1) bucket.splice(idx, 1);
    if (bucket.length === 0) this.logicalIndex.delete(entry.logicalKey);
  }

  private async releaseEntry(storageKey: string): Promise<void> {
    const entry = this.entries.get(storageKey);
    if (!entry) return;
    if (entry.refCount > 0) entry.refCount--;
    if (entry.prebound || entry.refCount > 0) return;

    this.removeEntryRecord(entry);
    await this.memory.free(entry.address);
    for (const depKey of entry.depStorageKeys) {
      await this.releaseEntry(depKey);
    }
  }

  private async ensureEntry(
    def: ThunkDef,
    near: bigint | undefined,
    stack: Set<string>,
    importOverrides: Map<string, bigint>,
  ): Promise<ThunkEntry> {
    if (stack.has(def.key)) {
      throw new Error(`Circular thunk dependency detected at "${def.key}"`);
    }

    const existing = this.findMatchingEntry(def.key, near);
    if (existing) return existing;

    // Check shared AddressAccessMap (global system DLL gadgets or shared regions).
    if (this.processId !== undefined) {
      const shared = this.accessMap.find(
        def.key,
        this.processId,
        near !== undefined ? (e) => isWithinRel32(near, e.address) : undefined,
      );
      if (shared) {
        return this.registerPrebound(def.key, shared.address, {
          kind: def.kind,
          size: def.size ?? def.bytes?.length ?? 0,
        });
      }
    }

    // Consult registered gadget resolvers before allocating anything.
    for (const resolver of this.gadgetResolvers) {
      const found = await resolver(def, near);
      if (
        found !== undefined &&
        (near === undefined || isWithinRel32(near, found))
      ) {
        return this.registerPrebound(def.key, found, {
          kind: def.kind,
          size: def.size ?? def.bytes?.length ?? 0,
        });
      }
    }

    const targetStorageKey =
      near !== undefined ? `${def.key}@near:0x${near.toString(16)}` : def.key;

    const pendingExact = this.inFlight.get(targetStorageKey);
    if (pendingExact) return pendingExact;

    // Also reuse an unconstrained in-flight install when no `near` bound is needed.
    if (near === undefined) {
      const pendingBase = this.inFlight.get(def.key);
      if (pendingBase) return pendingBase;
    }

    const promise = this.installNewEntry(
      def,
      targetStorageKey,
      near,
      stack,
      importOverrides,
    );
    this.inFlight.set(targetStorageKey, promise);
    try {
      return await promise;
    } finally {
      if (this.inFlight.get(targetStorageKey) === promise) {
        this.inFlight.delete(targetStorageKey);
      }
    }
  }

  private async installNewEntry(
    def: ThunkDef,
    storageKey: string,
    near: bigint | undefined,
    stack: Set<string>,
    importOverrides: Map<string, bigint>,
  ): Promise<ThunkEntry> {
    if (!def.bytes && !def.build) {
      throw new TypeError(`Thunk "${def.key}" must specify bytes or build()`);
    }

    const nextStack = new Set(stack);
    nextStack.add(def.key);

    const depMap = new Map<string, ThunkEntry>();
    const retainedDeps: ThunkEntry[] = [];
    let allocatedAddress: bigint | undefined;

    try {
      for (const dep of def.requires ?? []) {
        const depEntry = await this.ensureEntry(
          dep,
          undefined,
          nextStack,
          importOverrides,
        );
        depEntry.refCount++;
        retainedDeps.push(depEntry);
        depMap.set(dep.key, depEntry);
      }

      const estimatedSize = def.size ?? def.bytes?.length ?? 0;
      if (estimatedSize <= 0) {
        throw new RangeError(
          `Thunk "${def.key}" must have a positive byte size (got ${estimatedSize})`,
        );
      }

      allocatedAddress = await this.memory.alloc(estimatedSize, near);
      if (near !== undefined && !isWithinRel32(near, allocatedAddress)) {
        throw new RangeError(
          `Allocated thunk "${def.key}" at 0x${allocatedAddress.toString(16)} is outside rel32 range from 0x${near.toString(16)}`,
        );
      }

      // Resolve any declared import specs ahead of synchronous `build()`.
      const resolvedImports = new Map<string, bigint>(importOverrides);
      const declaredImports = (def as { __imports?: readonly string[] })
        .__imports;
      if (declaredImports && declaredImports.length > 0) {
        for (const spec of declaredImports) {
          if (resolvedImports.has(spec)) continue;
          if (this.importResolvers.length === 0) {
            throw new Error(
              `Thunk "${def.key}" requires import "${spec}", but no import resolver is configured (call registry.useImportResolver(...) or pass options.imports).`,
            );
          }
          let resolved: bigint | undefined;
          for (const resolver of this.importResolvers) {
            const addr = await resolver(spec);
            if (addr !== undefined) {
              resolved = addr;
              break;
            }
          }
          if (resolved === undefined) {
            throw new Error(
              `Failed to resolve import "${spec}" required by thunk "${def.key}"`,
            );
          }
          resolvedImports.set(spec, resolved);
        }
      }

      const bytes = def.build
        ? def.build({
            baseAddress: allocatedAddress,
            addrOf: (ref) => {
              const key = typeof ref === 'string' ? ref : ref.key;
              const hit = depMap.get(key) ?? this.findMatchingEntry(key);
              if (!hit) {
                throw new Error(
                  `Thunk "${def.key}" referenced undeclared dependency "${key}"`,
                );
              }
              return hit.address;
            },
            resolveImport: (spec) => {
              const hit = resolvedImports.get(spec);
              if (hit === undefined) {
                throw new Error(
                  `Thunk "${def.key}" referenced unresolved import "${spec}"`,
                );
              }
              return hit;
            },
          })
        : def.bytes!;

      if (bytes.length > estimatedSize) {
        throw new RangeError(
          `Thunk "${def.key}" emitted ${bytes.length} bytes exceeding allocated size ${estimatedSize}`,
        );
      }

      await this.memory.write(allocatedAddress, bytes);

      const entry: ThunkEntry = {
        storageKey,
        logicalKey: def.key,
        kind: def.kind,
        address: allocatedAddress,
        size: estimatedSize,
        prebound: false,
        depStorageKeys: retainedDeps.map((d) => d.storageKey),
        refCount: 0,
      };
      this.recordEntry(entry);
      if (this.processId !== undefined) {
        this.accessMap.grant(def.key, allocatedAddress, this.processId);
      }
      return entry;
    } catch (error) {
      if (allocatedAddress !== undefined) {
        await this.memory.free(allocatedAddress).catch(() => false);
      }
      for (const dep of retainedDeps) {
        await this.releaseEntry(dep.storageKey);
      }
      throw error;
    }
  }
}

/** Adapts any `ICallableMemoryAccessor` onto `ThunkMemoryAdapter`. */
export function createAccessorMemoryAdapter(
  accessor: ICallableMemoryAccessor,
): ThunkMemoryAdapter {
  return {
    async alloc(size: number, near?: bigint): Promise<bigint> {
      const addr =
        near !== undefined
          ? await accessor.allocNear(Number(near), size, {
              protection: MemoryProtection.EXECUTE_READWRITE,
            })
          : await accessor.alloc(
              size,
              null,
              MemoryProtection.EXECUTE_READWRITE,
            );
      return BigInt(resolveAddress(addr));
    },
    async write(address: bigint, bytes: Uint8Array): Promise<void> {
      await accessor.write(address, bytes);
    },
    async free(address: bigint): Promise<boolean> {
      return await accessor.free(address, 0, MemoryFreeType.RELEASE);
    },
  };
}

const accessorRegistries = new WeakMap<
  ICallableMemoryAccessor,
  ThunkRegistry
>();
const processRegistries = new Map<number, ThunkRegistry>();

/**
 * Returns the `ThunkRegistry` scoped to `accessor.processId` when available
 * (so multiple accessors targeting the same PID share installed thunks while
 * different PIDs remain strictly isolated). Falls back to per-accessor scoping
 * when `processId` is unset.
 */
export function getThunkRegistry(
  accessor: ICallableMemoryAccessor,
): ThunkRegistry {
  const pid = (accessor as { processId?: number }).processId;
  if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0) {
    let registry = processRegistries.get(pid);
    if (!registry) {
      registry = new ThunkRegistry(createAccessorMemoryAdapter(accessor), {
        processId: pid,
      });
      processRegistries.set(pid, registry);
    }
    return registry;
  }

  let registry = accessorRegistries.get(accessor);
  if (!registry) {
    registry = new ThunkRegistry(createAccessorMemoryAdapter(accessor));
    accessorRegistries.set(accessor, registry);
  }
  return registry;
}

/**
 * Clears the cached `ThunkRegistry` and `AddressAccessMap` entries for a PID
 * (call when a target process exits to prevent stale reuse after PID recycling).
 */
export function clearProcessThunkRegistry(
  pid: number,
  accessMap: AddressAccessMap<unknown> = globalAddressAccess,
): void {
  processRegistries.delete(pid);
  accessMap.revokePid(pid);
}

type MachineCodeSignature = [CTypeOrString, CTypeOrString[]];

interface RegistryEntry {
  readonly bytes: number[];
  readonly wrappers: Map<string, CMachineCode>;
}

const machineCodeRegistry = new Map<string, RegistryEntry>();

function keyForSignature([returns, args]: MachineCodeSignature): string {
  return JSON.stringify([
    normalizeType(returns),
    args.map((arg) => normalizeType(arg)),
  ]);
}

/**
 * Returns an identity-stable typed wrapper for a byte sequence and signature.
 * Bytes are canonicalized by content while wrappers are cached by normalized
 * ABI signature.
 */
export function registerMachineCode(
  bytes: readonly number[] | Uint8Array,
  sig: MachineCodeSignature,
): CMachineCode {
  const byteKey = byteHexKey(bytes);
  let entry = machineCodeRegistry.get(byteKey);
  if (!entry) {
    entry = { bytes: Array.from(bytes), wrappers: new Map() };
    machineCodeRegistry.set(byteKey, entry);
  }

  const signatureKey = keyForSignature(sig);
  let wrapper = entry.wrappers.get(signatureKey);
  if (!wrapper) {
    wrapper = createPendingMachineCode(sig, entry.bytes);
    entry.wrappers.set(signatureKey, wrapper);
  }
  return wrapper;
}

/**
 * Installs a registered `CMachineCode` thunk once per accessor through its
 * shared `ThunkRegistry` (supporting dedup, in-flight sharing, and `requires`).
 */
export async function installMachineCode(
  accessor: ICallableMemoryAccessor,
  machineCode: CMachineCode,
  options: {
    readonly key?: string;
    readonly kind?: ThunkKind;
    readonly requires?: readonly ThunkDef[];
    readonly near?: AddressLike | bigint;
  } = {},
): Promise<InstalledThunk> {
  const registry = getThunkRegistry(accessor);
  const bytes = Uint8Array.from(machineCode.bytes);
  const handle = await registry.ensure(
    {
      key: options.key ?? `mc:${byteHexKey(bytes)}`,
      kind: options.kind ?? 'callable',
      bytes,
      ...(options.requires ? { requires: options.requires } : {}),
    },
    ...(options.near !== undefined ? [{ near: options.near }] : []),
  );
  const address = Number(handle.address);
  return {
    accessor,
    machineCode,
    address,
    fn: createCFunction(address, [machineCode.returns, [...machineCode.args]]),
    handle,
  };
}
