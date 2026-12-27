/**
 * Scope describing which process IDs can directly dereference an address.
 * - `'global'`: explicitly marked universal across all processes.
 * - `{ kind: 'module'; module: string }`: valid ONLY in PIDs where the named
 *   module/DLL (lowercase, e.g. `'user32.dll'`, `'kernel32.dll'`) is verified
 *   to be loaded. Fail-closed: returns `false` if a PID's modules are unknown.
 * - `ReadonlySet<number>`: accessible only by the listed PIDs (e.g. private
 *   allocation or `[hostPid, targetPid]` for a shared memory region).
 */
export type AddressScope =
  | 'global'
  | { readonly kind: 'module'; readonly module: string }
  | ReadonlySet<number>;

export interface AddressAccessEntry<Meta = unknown> {
  readonly key: string;
  readonly address: bigint;
  readonly scope: AddressScope;
  readonly meta?: Meta;
}

interface InternalEntry<Meta> {
  readonly key: string;
  readonly address: bigint;
  scope:
    | 'global'
    | { readonly kind: 'module'; readonly module: string }
    | Set<number>;
  meta?: Meta;
}

function normalizeModuleName(moduleName: string): string {
  return moduleName.trim().toLowerCase();
}

/**
 * Generic, zero-hot-path address visibility tracker shared across packages
 * (`exoproc-thunks`, `bun-nshm`, `bun-nthread`, `bun-minhook`, `exoproc-accessors`).
 *
 * Queried only at link / lookup time so normal `Pointer` reads/writes keep
 * full native speed with zero per-access overhead.
 */
export class AddressAccessMap<Meta = unknown> {
  private readonly byKey = new Map<string, InternalEntry<Meta>[]>();
  private readonly loadedModules = new Map<number, Set<string>>();

  /**
   * Records the full set of modules/DLLs verified as loaded in `pid`
   * (replaces any previous list for `pid`). Case-insensitive.
   */
  public setProcessModules(pid: number, modules: Iterable<string>): void {
    const next = new Set<string>();
    for (const m of modules) {
      const norm = normalizeModuleName(m);
      if (norm) next.add(norm);
    }
    this.loadedModules.set(pid, next);
  }

  /** Marks a single module/DLL as loaded in `pid`. Case-insensitive. */
  public addProcessModule(pid: number, moduleName: string): void {
    const norm = normalizeModuleName(moduleName);
    if (!norm) return;
    let set = this.loadedModules.get(pid);
    if (!set) {
      set = new Set();
      this.loadedModules.set(pid, set);
    }
    set.add(norm);
  }

  /** Returns `true` if `moduleName` is known to be loaded in `pid`. */
  public hasProcessModule(pid: number, moduleName: string): boolean {
    const set = this.loadedModules.get(pid);
    if (!set) return false;
    return set.has(normalizeModuleName(moduleName));
  }

  /**
   * Marks `(key, address)` as accessible in every process where `moduleName`
   * is verified to be loaded (fail-closed when a PID's module list is unknown).
   */
  public grantModule(
    key: string,
    address: bigint,
    moduleName: string,
    meta?: Meta,
  ): AddressAccessEntry<Meta> {
    const scope = {
      kind: 'module' as const,
      module: normalizeModuleName(moduleName),
    };
    const existing = this.findExact(key, address);
    if (existing) {
      existing.scope = scope;
      if (meta !== undefined) existing.meta = meta;
      return existing;
    }
    const entry: InternalEntry<Meta> = {
      key,
      address,
      scope,
      ...(meta !== undefined ? { meta } : {}),
    };
    this.pushEntry(entry);
    return entry;
  }

  /**
   * Marks `(key, address)` as unconditionally accessible from every process.
   * Prefer `grantModule(...)` for DLL addresses since not every DLL is loaded
   * in every process.
   */
  public grantGlobal(
    key: string,
    address: bigint,
    meta?: Meta,
  ): AddressAccessEntry<Meta> {
    const existing = this.findExact(key, address);
    if (existing) {
      existing.scope = 'global';
      if (meta !== undefined) existing.meta = meta;
      return existing;
    }
    const entry: InternalEntry<Meta> = {
      key,
      address,
      scope: 'global',
      ...(meta !== undefined ? { meta } : {}),
    };
    this.pushEntry(entry);
    return entry;
  }

  /**
   * Marks `(key, address)` as accessible from one or more specific PIDs.
   * Merges PIDs if the same `(key, address)` already exists as a PID-scoped entry.
   */
  public grant(
    key: string,
    address: bigint,
    pids: number | Iterable<number>,
    meta?: Meta,
  ): AddressAccessEntry<Meta> {
    const pidList = typeof pids === 'number' ? [pids] : Array.from(pids);
    const existing = this.findExact(key, address);
    if (existing) {
      if (existing.scope instanceof Set) {
        for (const pid of pidList) existing.scope.add(pid);
      }
      if (meta !== undefined) existing.meta = meta;
      return existing;
    }
    const entry: InternalEntry<Meta> = {
      key,
      address,
      scope: new Set(pidList),
      ...(meta !== undefined ? { meta } : {}),
    };
    this.pushEntry(entry);
    return entry;
  }

  /** Returns `true` when `pid` can safely access `entry`. */
  public canAccess(entry: AddressAccessEntry<Meta>, pid: number): boolean {
    if (entry.scope === 'global') return true;
    if (entry.scope instanceof Set) return entry.scope.has(pid);
    if ('kind' in entry.scope && entry.scope.kind === 'module') {
      return this.hasProcessModule(pid, entry.scope.module);
    }
    return false;
  }

  /** Returns `true` when `pid` can safely access `(key, address)`. */
  public canAccessAddress(key: string, address: bigint, pid: number): boolean {
    const entry = this.findExact(key, address);
    return entry !== undefined && this.canAccess(entry, pid);
  }

  /**
   * Finds the first entry for `key` accessible by `pid` (and matching an
   * optional `predicate`, e.g. `isWithinRel32`).
   */
  public find(
    key: string,
    pid: number,
    predicate?: (entry: AddressAccessEntry<Meta>) => boolean,
  ): AddressAccessEntry<Meta> | undefined {
    const bucket = this.byKey.get(key);
    if (!bucket) return undefined;
    for (const entry of bucket) {
      if (!this.canAccess(entry, pid)) continue;
      if (predicate && !predicate(entry)) continue;
      return entry;
    }
    return undefined;
  }

  /** Lists all entries (or only entries for `key`). */
  public list(key?: string): AddressAccessEntry<Meta>[] {
    if (key !== undefined) {
      return [...(this.byKey.get(key) ?? [])];
    }
    const out: AddressAccessEntry<Meta>[] = [];
    for (const bucket of this.byKey.values()) {
      out.push(...bucket);
    }
    return out;
  }

  /** Lists every entry directly accessible by `pid`. */
  public listAccessibleBy(pid: number): AddressAccessEntry<Meta>[] {
    const out: AddressAccessEntry<Meta>[] = [];
    for (const bucket of this.byKey.values()) {
      for (const entry of bucket) {
        if (this.canAccess(entry, pid)) out.push(entry);
      }
    }
    return out;
  }

  /**
   * Revokes access to `(key, address)`.
   * - When `pid` is omitted, deletes the entry entirely (including global/module).
   * - When `pid` is provided, removes `pid` from PID-scoped entries and deletes
   *   the entry if no PIDs remain. Never mutates global/module entries.
   */
  public revoke(key: string, address: bigint, pid?: number): boolean {
    const bucket = this.byKey.get(key);
    if (!bucket) return false;
    const idx = bucket.findIndex((e) => e.address === address);
    if (idx === -1) return false;
    const entry = bucket[idx]!;
    if (pid === undefined) {
      bucket.splice(idx, 1);
      if (bucket.length === 0) this.byKey.delete(key);
      return true;
    }
    if (!(entry.scope instanceof Set)) return false;
    const removed = entry.scope.delete(pid);
    if (removed && entry.scope.size === 0) {
      bucket.splice(idx, 1);
      if (bucket.length === 0) this.byKey.delete(key);
    }
    return removed;
  }

  /**
   * Removes `pid` and its loaded-module cache from every PID-scoped entry.
   * Returns entries that became completely orphaned (zero remaining PIDs) so
   * callers can free them.
   */
  public revokePid(pid: number): AddressAccessEntry<Meta>[] {
    this.loadedModules.delete(pid);
    const orphaned: AddressAccessEntry<Meta>[] = [];
    for (const [key, bucket] of this.byKey) {
      for (let i = bucket.length - 1; i >= 0; i--) {
        const entry = bucket[i]!;
        if (!(entry.scope instanceof Set)) continue;
        if (!entry.scope.delete(pid)) continue;
        if (entry.scope.size === 0) {
          bucket.splice(i, 1);
          orphaned.push(entry);
        }
      }
      if (bucket.length === 0) this.byKey.delete(key);
    }
    return orphaned;
  }

  public clear(): void {
    this.byKey.clear();
    this.loadedModules.clear();
  }

  private findExact(
    key: string,
    address: bigint,
  ): InternalEntry<Meta> | undefined {
    const bucket = this.byKey.get(key);
    return bucket?.find((e) => e.address === address);
  }

  private pushEntry(entry: InternalEntry<Meta>): void {
    let bucket = this.byKey.get(entry.key);
    if (!bucket) {
      bucket = [];
      this.byKey.set(entry.key, bucket);
    }
    bucket.push(entry);
  }
}

/** Process-wide shared address access map for cross-package reuse. */
export const globalAddressAccess = new AddressAccessMap();
