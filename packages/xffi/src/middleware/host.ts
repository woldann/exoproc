import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { AddressLike } from '../pointer.js';
import type { CFunction } from '../cfunction.js';
import type { CMachineCode } from '../cmachinecode.js';
import type { CCallResult } from '../types.js';
import type { ISyncCallableMemoryAccessor } from '../iaccessor.js';
import {
  type IHostAccessor,
  type IMiddlewareAccessor,
  isMiddlewareAccessor,
} from './base.js';
import { InittableMiddlewareAccessor } from './inittable.js';

export class AccessorSealedError extends Error {
  constructor(
    message: string = 'HostAccessor is sealed/hibernated after save(). Restore from file to resume operations.',
  ) {
    super(message);
    this.name = 'AccessorSealedError';
  }
}

/**
 * Descriptor for a layer in the accessor decorator chain.
 */
export interface LayerDescriptor {
  type: string;
  state?: Record<string, any>;
}

/**
 * Serializable snapshot of a HostAccessor session configuration, pipeline, and state.
 */
export interface HostAccessorSession {
  version: number;
  savedAt: string;
  processId: number;
  threadId?: number;
  accessorType: string;
  pipeline?: LayerDescriptor[];
  metadata?: Record<string, any>;
  options?: Record<string, any>;
  stubs?: Record<string, string>;
}

/**
 * Executes a function under an exclusive file lock (`${filePath}.lock`).
 * Handles stale locks (>10s) and retries until timeout.
 */
export function withFileLockSync<T>(
  filePath: string,
  fn: () => T,
  timeoutMs = 5000,
): T {
  const absTarget = resolve(filePath);
  const dir = dirname(absTarget);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }

  const lockPath = `${absTarget}.lock`;
  const startTime = Date.now();
  let fd: number | null = null;

  while (fd === null) {
    try {
      fd = openSync(lockPath, 'wx');
    } catch (err: any) {
      if (err.code === 'EEXIST') {
        try {
          const stats = statSync(lockPath);
          if (Date.now() - stats.mtimeMs > 10000) {
            try {
              unlinkSync(lockPath);
            } catch {}
            continue;
          }
        } catch {
          continue;
        }

        if (Date.now() - startTime > timeoutMs) {
          throw new Error(
            `Timeout waiting for file lock on "${lockPath}" after ${timeoutMs}ms`,
          );
        }

        const waitUntil = Date.now() + 25;
        while (Date.now() < waitUntil) {
          /* spin */
        }
      } else {
        throw err;
      }
    }
  }

  try {
    return fn();
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
    try {
      if (existsSync(lockPath)) {
        unlinkSync(lockPath);
      }
    } catch {}
  }
}

/**
 * Executes an async function under an exclusive file lock (`${filePath}.lock`).
 * Handles stale locks (>10s) and retries until timeout.
 */
export async function withFileLock<T>(
  filePath: string,
  fn: () => T | Promise<T>,
  timeoutMs = 5000,
): Promise<T> {
  const absTarget = resolve(filePath);
  const dir = dirname(absTarget);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }

  const lockPath = `${absTarget}.lock`;
  const startTime = Date.now();
  let fd: number | null = null;

  while (fd === null) {
    try {
      fd = openSync(lockPath, 'wx');
    } catch (err: any) {
      if (err.code === 'EEXIST') {
        try {
          const stats = statSync(lockPath);
          if (Date.now() - stats.mtimeMs > 10000) {
            try {
              unlinkSync(lockPath);
            } catch {}
            continue;
          }
        } catch {
          continue;
        }

        if (Date.now() - startTime > timeoutMs) {
          throw new Error(
            `Timeout waiting for file lock on "${lockPath}" after ${timeoutMs}ms`,
          );
        }

        await new Promise((r) => setTimeout(r, 25));
      } else {
        throw err;
      }
    }
  }

  try {
    return await fn();
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
    try {
      if (existsSync(lockPath)) {
        unlinkSync(lockPath);
      }
    } catch {}
  }
}

/**
 * HostAccessor is a base class that automatically initializes all nested InittableMiddlewareAccessors
 * in the backend decorator chain.
 */
export class HostAccessor extends InittableMiddlewareAccessor {
  override get processId(): number {
    return this._processId;
  }

  protected _sessionMetadata: Record<string, any> = {};
  public _options?: Record<string, any>;
  protected _isSealed: boolean = false;

  get isSealed(): boolean {
    return this._isSealed;
  }

  seal(): void {
    this._isSealed = true;
  }

  protected checkSealed(): void {
    if (this._isSealed) {
      throw new AccessorSealedError();
    }
  }

  constructor(backend: ISyncCallableMemoryAccessor, root?: IHostAccessor) {
    super(backend, root ?? (null as any));
    if (!root) {
      (this as any).root = this;
    }
    let b: ISyncCallableMemoryAccessor = backend;
    while (isMiddlewareAccessor(b)) {
      b = b.backend;
    }
    if (b) {
      this._processId = b.processId;
    }
  }

  protected override async readAfterInit(
    address: AddressLike,
    size: number,
    offset = 0,
  ): Promise<Buffer> {
    this.checkSealed();
    return super.readAfterInit(address, size, offset);
  }

  protected override readAfterInitSync(
    address: AddressLike,
    size: number,
    offset = 0,
  ): Buffer {
    this.checkSealed();
    return super.readAfterInitSync(address, size, offset);
  }

  protected override async writeAfterInit(
    address: AddressLike,
    data: Buffer | Uint8Array,
    offset = 0,
  ): Promise<number> {
    this.checkSealed();
    return super.writeAfterInit(address, data, offset);
  }

  protected override writeAfterInitSync(
    address: AddressLike,
    data: Buffer | Uint8Array,
    offset = 0,
  ): number {
    this.checkSealed();
    return super.writeAfterInitSync(address, data, offset);
  }

  protected override async allocAfterInit(
    size: number | any,
    address: AddressLike | null = null,
    protection?: any,
    allocationType?: any,
  ): Promise<AddressLike> {
    this.checkSealed();
    return super.allocAfterInit(size, address, protection, allocationType);
  }

  protected override allocAfterInitSync(
    size: number | any,
    address: AddressLike | null = null,
    protection?: any,
    allocationType?: any,
  ): AddressLike {
    this.checkSealed();
    return super.allocAfterInitSync(size, address, protection, allocationType);
  }

  protected override async freeAfterInit(
    address: AddressLike,
    size = 0,
    freeType?: any,
  ): Promise<boolean> {
    this.checkSealed();
    return super.freeAfterInit(address, size, freeType);
  }

  protected override freeAfterInitSync(
    address: AddressLike,
    size = 0,
    freeType?: any,
  ): boolean {
    this.checkSealed();
    return super.freeAfterInitSync(address, size, freeType);
  }

  protected override async protectAfterInit(
    address: AddressLike,
    size: number,
    newProtect: any,
  ): Promise<number> {
    this.checkSealed();
    return super.protectAfterInit(address, size, newProtect);
  }

  protected override protectAfterInitSync(
    address: AddressLike,
    size: number,
    newProtect: any,
  ): number {
    this.checkSealed();
    return super.protectAfterInitSync(address, size, newProtect);
  }

  protected override async queryAfterInit(address: AddressLike): Promise<any> {
    this.checkSealed();
    return super.queryAfterInit(address);
  }

  protected override queryAfterInitSync(address: AddressLike): any {
    this.checkSealed();
    return super.queryAfterInitSync(address);
  }

  protected override async callAfterInit(
    func: CFunction,
    args: any[],
  ): Promise<CCallResult> {
    this.checkSealed();
    return super.callAfterInit(func, args);
  }

  protected override callAfterInitSync(
    func: CFunction,
    args: any[],
  ): CCallResult {
    this.checkSealed();
    return super.callAfterInitSync(func, args);
  }

  protected override async machineCodeAfterInit(
    machineCode: CMachineCode,
  ): Promise<number> {
    this.checkSealed();
    return super.machineCodeAfterInit(machineCode);
  }

  protected override machineCodeAfterInitSync(
    machineCode: CMachineCode,
  ): number {
    this.checkSealed();
    return super.machineCodeAfterInitSync(machineCode);
  }

  /**
   * Sets custom session metadata (e.g. process name, window title, plugin info).
   */
  setSessionMetadata(key: string, value: any): this {
    this._sessionMetadata[key] = value;
    return this;
  }

  /**
   * Gets a copy of the attached session metadata.
   */
  getSessionMetadata(): Record<string, any> {
    return { ...this._sessionMetadata };
  }

  /**
   * Serializes the accessor state and builds a declarative pipeline blueprint.
   * If options.hibernate is true, stateful layers (e.g. NThread) will be hibernated (handles closed, remote thread left parked).
   * By default (options.hibernate = false), state is captured non-destructively via saveState() so the accessor remains fully operational.
   */
  toJSON(options?: { hibernate?: boolean }): HostAccessorSession {
    const chainLayers: any[] = [];
    const visited = new Set<any>();

    const traverse = (start: any) => {
      let curr = start;
      while (curr && !visited.has(curr)) {
        visited.add(curr);
        chainLayers.push(curr);

        if (typeof curr.getTarget === 'function') {
          const t = curr.getTarget();
          if (
            t &&
            t !== curr &&
            t !== curr.root &&
            t !== this &&
            !visited.has(t)
          ) {
            traverse(t);
          }
        } else if (
          curr.target &&
          curr.target !== curr &&
          curr.target !== curr.root &&
          curr.target !== this &&
          !visited.has(curr.target)
        ) {
          traverse(curr.target);
        }

        curr = curr.backend;
      }
    };

    traverse(this.backend);

    const directNt = (this as any).nthread;
    if (directNt && !visited.has(directNt)) {
      traverse(directNt);
    }

    const shouldHibernate = options?.hibernate ?? false;
    const pipeline: LayerDescriptor[] = [];
    // Walk from base (innermost backend) to top (outermost middleware)
    for (let i = chainLayers.length - 1; i >= 0; i--) {
      const layer = chainLayers[i];
      const type = layer.constructor?.name || 'MiddlewareAccessor';
      let state: any = undefined;
      if (shouldHibernate && typeof layer.hibernate === 'function') {
        state = layer.hibernate();
      } else if (typeof layer.saveState === 'function') {
        state = layer.saveState();
      }
      pipeline.push({ type, ...(state !== undefined ? { state } : {}) });
    }

    const threadId =
      (this as any).nthread?.threadId ??
      (this as any).threadId ??
      (this as any)._threadId;

    return {
      version: 2,
      savedAt: new Date().toISOString(),
      processId: this.processId,
      ...(threadId !== undefined ? { threadId } : {}),
      accessorType: this.constructor.name || 'HostAccessor',
      pipeline,
      metadata: { ...this._sessionMetadata },
      options: this._options ? { ...this._options } : undefined,
    };
  }

  /**
   * Hibernates the accessor stack, seals this instance so it cannot be further operated on,
   * and saves the session to a JSON file synchronously under an exclusive file lock.
   *
   * @param filePath Target JSON file path (defaults to previously loaded _sessionFilePath if omitted).
   * @returns Absolute path of the written session file.
   */
  saveToFileSync(filePath?: string): string {
    this.checkSealed();

    const targetPath = filePath ?? (this as any)._sessionFilePath;
    if (!targetPath) {
      throw new Error(
        'No target filePath specified for saveToFileSync() and no _sessionFilePath found',
      );
    }

    const absPath = resolve(targetPath);
    const session = this.toJSON({ hibernate: true });

    withFileLockSync(absPath, () => {
      const dir = dirname(absPath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
      writeFileSync(absPath, JSON.stringify(session, null, 2), 'utf8');
    });

    (this as any)._sessionFilePath = absPath;

    // Seal this instance after saving
    this.seal();

    return absPath;
  }

  /**
   * Saves the accessor session configuration to a file asynchronously under an exclusive file lock.
   *
   * @param filePath Target JSON file path (defaults to previously loaded _sessionFilePath if omitted).
   * @returns Absolute path of the written session file.
   */
  async saveToFile(filePath?: string): Promise<string> {
    this.checkSealed();

    const targetPath = filePath ?? (this as any)._sessionFilePath;
    if (!targetPath) {
      throw new Error(
        'No target filePath specified for saveToFile() and no _sessionFilePath found',
      );
    }

    const absPath = resolve(targetPath);
    const session = this.toJSON({ hibernate: true });

    await withFileLock(absPath, async () => {
      const dir = dirname(absPath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
      writeFileSync(absPath, JSON.stringify(session, null, 2), 'utf8');
    });

    (this as any)._sessionFilePath = absPath;

    // Seal this instance after saving
    this.seal();

    return absPath;
  }

  /** Alias for saveToFile */
  async save(filePath?: string): Promise<string> {
    return this.saveToFile(filePath);
  }

  /** Alias for saveToFileSync */
  saveSync(filePath?: string): string {
    return this.saveToFileSync(filePath);
  }

  /**
   * Reads and parses a HostAccessorSession from a JSON file under file lock without consuming it.
   *
   * @param filePath Target JSON file path.
   * @returns Parsed HostAccessorSession object.
   */
  static loadSession(filePath: string): HostAccessorSession {
    const absPath = resolve(filePath);
    return withFileLockSync(absPath, () => {
      if (!existsSync(absPath)) {
        throw new Error(`HostAccessor session file not found: ${absPath}`);
      }
      const raw = readFileSync(absPath, 'utf8');
      const session = JSON.parse(raw) as HostAccessorSession;
      if (!session || typeof session.processId !== 'number') {
        throw new Error(`Invalid HostAccessor session file: ${absPath}`);
      }
      return session;
    });
  }

  private static restorers = new Map<
    string,
    (
      session: HostAccessorSession,
      overrideOptions?: any,
    ) => Promise<HostAccessor>
  >();

  /**
   * Registers a factory function to restore a specific accessorType from a saved session.
   */
  static registerRestorer(
    accessorType: string,
    restorer: (
      session: HostAccessorSession,
      overrideOptions?: any,
    ) => Promise<HostAccessor>,
  ): void {
    HostAccessor.restorers.set(accessorType, restorer);
  }

  /**
   * Restores an active HostAccessor from a previously saved session file under an exclusive file lock.
   * By default, consumes (deletes) the session file upon load to prevent concurrent execution conflicts.
   *
   * @param filePath Path to session JSON file.
   * @param overrideOptions Options to merge or { consume?: boolean } (default: true).
   */
  static async restoreFromFile(
    filePath: string,
    overrideOptions?: any,
  ): Promise<HostAccessor> {
    const absPath = resolve(filePath);
    const shouldConsume = overrideOptions?.consume !== false;

    let session: HostAccessorSession | undefined;

    await withFileLock(absPath, async () => {
      if (!existsSync(absPath)) {
        throw new Error(`HostAccessor session file not found: ${absPath}`);
      }
      const raw = readFileSync(absPath, 'utf8');
      session = JSON.parse(raw) as HostAccessorSession;
      if (!session || typeof session.processId !== 'number') {
        throw new Error(`Invalid HostAccessor session file: ${absPath}`);
      }
      if (shouldConsume) {
        try {
          unlinkSync(absPath);
        } catch {}
      }
    });

    if (!session) {
      throw new Error(`Failed to load session from ${absPath}`);
    }

    const restorer =
      HostAccessor.restorers.get(session.accessorType) ??
      HostAccessor.restorers.get('default');

    if (!restorer) {
      throw new Error(
        `No restorer registered for accessorType: "${session.accessorType}". ` +
          `Ensure 'exoproc-accessors' is imported or register a custom restorer via HostAccessor.registerRestorer().`,
      );
    }

    const accessor = await restorer(session, overrideOptions);
    (accessor as any)._sessionFilePath = absPath;
    return accessor;
  }

  /**
   * Convenience alias: loads and rehydrates an accessor from a saved session file.
   */
  static async load(
    filePath: string,
    overrideOptions?: any,
  ): Promise<HostAccessor> {
    return await HostAccessor.restoreFromFile(filePath, overrideOptions);
  }

  protected override async onInit(): Promise<void> {
    // No-op. Chain initialization is automatically propagated by init().
  }

  protected override onInitSync(): void {
    // No-op. Chain initialization is automatically propagated by initSync().
  }

  // No-op by default -- see IHostAccessor.registerChild's doc comment.
  // RaceHostAccessor (exoproc-accessors) is the only override that does
  // anything with it.
  registerChild(_child: IMiddlewareAccessor): void {}

  // deinit()/deinitSync() are inherited as-is from InittableMiddlewareAccessor:
  // deinitNext()/deinitNextSync() already walk the whole `backend` chain and
  // deinit every InittableMiddlewareAccessor on it, so there's nothing left
  // for HostAccessor to reconcile separately.
}
