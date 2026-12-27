import {
  type AddressLike,
  type CCallResult,
  type CFunction,
  type CoreModulesStatus,
  InittableMiddlewareAccessor,
  Kernel32Impl,
  PROCESSENTRY32W_SIZE,
  ProcessAccess,
  resolveAddress,
  ToolhelpSnapshotFlag,
  verifyCoreModules,
  verifyCoreModulesSync,
} from 'bun-xffi';

/**
 * Middleware Accessor that caches target process metadata (bitness, process name, core modules status)
 * on demand, and intercepts dynamic module queries to cache returned module handles.
 */
export class ProcessCacheAccessor extends InittableMiddlewareAccessor {
  private static readonly TARGET_MODULE_NAMES = new Set([
    'msvcrt',
    'msvcrt.dll',
    'user32',
    'user32.dll',
  ]);

  /** Pure, no I/O -- shared by every place that needs to trim/lowercase a module name buffer. */
  private static extractModuleName(buf: Buffer): string {
    let len = buf.indexOf(0);
    if (len === -1) len = buf.length;
    return buf.subarray(0, len).toString('utf8').toLowerCase();
  }

  /** Pure, no I/O -- shared by callAfterInit()/callAfterInitSync(). */
  private static resolveTrackedAddrs() {
    return {
      getModuleHandleExAAddr: resolveAddress(
        Kernel32Impl.GetModuleHandleExA.ptr,
      ),
      getModuleHandleAAddr: resolveAddress(Kernel32Impl.GetModuleHandleA.ptr),
      getCurrentProcessAddr: resolveAddress(Kernel32Impl.GetCurrentProcess.ptr),
      getCurrentProcessIdAddr: resolveAddress(
        Kernel32Impl.GetCurrentProcessId.ptr,
      ),
    };
  }

  /** Pure, no I/O -- shared by getIs64Bit()/getIs64BitSync() to find an already-open handle in the chain. */
  private static findOpenHandleInChain(backend: any): any {
    let curr: any = backend;
    while (curr) {
      if (
        curr.handle !== undefined &&
        curr.handle !== null &&
        Number(curr.handle) !== 0
      ) {
        return curr.handle;
      }
      curr = curr.backend;
    }
    return null;
  }

  private writeMemoryCache = new Map<number, Buffer>();
  private moduleHandleCache = new Map<string, bigint>();
  private cachedIs64Bit: boolean | null = null;
  private cachedProcessName: string | null = null;
  private cachedCoreModules: CoreModulesStatus | null = null;

  protected async onInit(): Promise<void> {
    // Empty JIT initialization since metadata is queried on demand
  }

  protected onInitSync(): void {
    // Empty JIT initialization since metadata is queried on demand
  }

  /** Core of getIs64Bit()/getIs64BitSync() -- entirely local/synchronous Win32 calls already, so both share this verbatim. */
  private getIs64BitCore(): boolean {
    if (this.cachedIs64Bit !== null) {
      return this.cachedIs64Bit;
    }

    const handle = ProcessCacheAccessor.findOpenHandleInChain(this.backend);
    const hProcess =
      handle ||
      Kernel32Impl.OpenProcess(
        ProcessAccess.QUERY_INFORMATION | ProcessAccess.VM_READ,
        0,
        this.processId,
      );
    const ownsHandle = !handle && hProcess && Number(hProcess) !== 0;

    if (hProcess && Number(hProcess) !== 0) {
      try {
        const wow64Buf = Buffer.alloc(4);
        const success = Kernel32Impl.IsWow64Process(hProcess, wow64Buf);
        if (Number(success) !== 0) {
          const is32Bit = wow64Buf.readUInt32LE(0) !== 0;
          this.cachedIs64Bit = !is32Bit;
        } else {
          this.cachedIs64Bit = true; // Default to 64-bit on failure
        }
      } finally {
        if (ownsHandle) {
          Kernel32Impl.CloseHandle(hProcess);
        }
      }
    } else {
      this.cachedIs64Bit = true;
    }

    return this.cachedIs64Bit;
  }

  public async getIs64Bit(): Promise<boolean> {
    await this.init();
    return this.getIs64BitCore();
  }

  /** Sync twin of getIs64Bit() -- initializes the chain via initSync() if it hasn't run yet. */
  public getIs64BitSync(): boolean {
    if (!this.isInitializingSync) {
      this.initSync();
    }
    return this.getIs64BitCore();
  }

  /** Core of getProcessName()/getProcessNameSync() -- entirely local/synchronous Win32 calls already, so both share this verbatim. */
  private getProcessNameCore(): string {
    if (this.cachedProcessName !== null) {
      return this.cachedProcessName;
    }

    const hSnapshot = Kernel32Impl.CreateToolhelp32Snapshot(
      ToolhelpSnapshotFlag.PROCESS,
      0,
    );
    if (hSnapshot && Number(hSnapshot) !== 0 && Number(hSnapshot) !== -1) {
      try {
        const size = PROCESSENTRY32W_SIZE;
        const buf = Buffer.alloc(size);
        buf.writeUInt32LE(size, 0);

        let ok = Kernel32Impl.Process32FirstW(hSnapshot, buf);
        while (Number(ok) !== 0) {
          const pid = buf.readUInt32LE(8);
          if (pid === this.processId) {
            const nameBuf = buf.subarray(44, 44 + 520);
            let len = 0;
            for (let i = 0; i < nameBuf.length; i += 2) {
              if (nameBuf[i] === 0 && nameBuf[i + 1] === 0) {
                len = i;
                break;
              }
            }
            this.cachedProcessName = nameBuf
              .subarray(0, len)
              .toString('utf16le');
            break;
          }
          buf.writeUInt32LE(size, 0);
          ok = Kernel32Impl.Process32NextW(hSnapshot, buf);
        }
      } finally {
        Kernel32Impl.CloseHandle(hSnapshot);
      }
    }

    return this.cachedProcessName ?? '';
  }

  public async getProcessName(): Promise<string> {
    await this.init();
    return this.getProcessNameCore();
  }

  /** Sync twin of getProcessName() -- initializes the chain via initSync() if it hasn't run yet. */
  public getProcessNameSync(): string {
    if (!this.isInitializingSync) {
      this.initSync();
    }
    return this.getProcessNameCore();
  }

  public async getCoreModules(): Promise<CoreModulesStatus> {
    await this.init();
    if (this.cachedCoreModules !== null) {
      return this.cachedCoreModules;
    }

    this.cachedCoreModules = await verifyCoreModules(this);
    return this.cachedCoreModules;
  }

  /** Sync twin of getCoreModules() -- initializes the chain via initSync() if it hasn't run yet. */
  public getCoreModulesSync(): CoreModulesStatus {
    if (!this.isInitializingSync) {
      this.initSync();
    }
    if (this.cachedCoreModules !== null) {
      return this.cachedCoreModules;
    }

    this.cachedCoreModules = verifyCoreModulesSync(this);
    return this.cachedCoreModules;
  }

  protected override async writeAfterInit(
    address: AddressLike,
    data: Buffer | Uint8Array,
    offset = 0,
  ): Promise<number> {
    const addrVal = resolveAddress(address) + offset;
    const buf = data instanceof Buffer ? data : Buffer.from(data);
    this.writeMemoryCache.set(addrVal, buf);
    return super.writeAfterInit(address, data, offset);
  }

  protected override writeAfterInitSync(
    address: AddressLike,
    data: Buffer | Uint8Array,
    offset = 0,
  ): number {
    const addrVal = resolveAddress(address) + offset;
    const buf = data instanceof Buffer ? data : Buffer.from(data);
    this.writeMemoryCache.set(addrVal, buf);
    return super.writeAfterInitSync(address, data, offset);
  }

  /** Cache lookup for a module name buffer at `namePtr` -- pure, no I/O; `null` means the caller must read it remotely. */
  private cachedModuleName(namePtr: number): string | null {
    const writtenBuf = this.writeMemoryCache.get(namePtr);
    return writtenBuf
      ? ProcessCacheAccessor.extractModuleName(writtenBuf)
      : null;
  }

  private async resolveModuleName(namePtr: number): Promise<string> {
    const cached = this.cachedModuleName(namePtr);
    if (cached !== null) return cached;
    try {
      const buf = await this.root.read(namePtr, 256);
      return ProcessCacheAccessor.extractModuleName(buf);
    } catch {
      return '';
    }
  }

  private resolveModuleNameSync(namePtr: number): string {
    const cached = this.cachedModuleName(namePtr);
    if (cached !== null) return cached;
    try {
      const buf = this.root.readSync(namePtr, 256);
      return ProcessCacheAccessor.extractModuleName(buf);
    } catch {
      return '';
    }
  }

  protected override async callAfterInit(
    func: CFunction,
    args: any[],
  ): Promise<CCallResult> {
    const funcAddr = resolveAddress(func.ptr);
    const {
      getModuleHandleExAAddr,
      getModuleHandleAAddr,
      getCurrentProcessAddr,
      getCurrentProcessIdAddr,
    } = ProcessCacheAccessor.resolveTrackedAddrs();

    if (funcAddr === getCurrentProcessAddr) {
      return 0xffffffffffffffffn;
    } else if (funcAddr === getCurrentProcessIdAddr) {
      return this.processId;
    }

    if (funcAddr === getModuleHandleExAAddr && args.length >= 3) {
      const flags = Number(args[0]);
      const namePtr = resolveAddress(args[1]);
      const outPtr = resolveAddress(args[2]);

      const isFromAddress = (flags & 4) !== 0;
      if (!isFromAddress && BigInt(namePtr) !== 0n) {
        const moduleName = await this.resolveModuleName(namePtr);
        const isTargetModule =
          ProcessCacheAccessor.TARGET_MODULE_NAMES.has(moduleName);

        if (isTargetModule && this.moduleHandleCache.has(moduleName)) {
          const cachedHModule = this.moduleHandleCache.get(moduleName)!;
          const hModuleBuf = Buffer.alloc(8);
          hModuleBuf.writeBigUInt64LE(cachedHModule, 0);
          await this.root.write(outPtr, hModuleBuf);
          return 1;
        }

        const result = await this.backend.call(func, args);
        if (isTargetModule && Number(result) !== 0) {
          const hModuleBuf = await this.root.read(outPtr, 8);
          const hModule = hModuleBuf.readBigUInt64LE(0);
          this.moduleHandleCache.set(moduleName, hModule);
        }
        return result;
      }
    } else if (funcAddr === getModuleHandleAAddr && args.length >= 1) {
      const namePtr = resolveAddress(args[0]);
      if (BigInt(namePtr) !== 0n) {
        const moduleName = await this.resolveModuleName(namePtr);
        const isTargetModule =
          ProcessCacheAccessor.TARGET_MODULE_NAMES.has(moduleName);

        if (isTargetModule && this.moduleHandleCache.has(moduleName)) {
          return this.moduleHandleCache.get(moduleName)!;
        }

        const result = await this.backend.call(func, args);
        if (isTargetModule && result && Number(result) !== 0) {
          this.moduleHandleCache.set(moduleName, BigInt(result));
        }
        return result;
      }
    }

    return super.callAfterInit(func, args);
  }

  protected override callAfterInitSync(
    func: CFunction,
    args: any[],
  ): CCallResult {
    const funcAddr = resolveAddress(func.ptr);
    const {
      getModuleHandleExAAddr,
      getModuleHandleAAddr,
      getCurrentProcessAddr,
      getCurrentProcessIdAddr,
    } = ProcessCacheAccessor.resolveTrackedAddrs();

    if (funcAddr === getCurrentProcessAddr) {
      return 0xffffffffffffffffn;
    } else if (funcAddr === getCurrentProcessIdAddr) {
      return this.processId;
    }

    if (funcAddr === getModuleHandleExAAddr && args.length >= 3) {
      const flags = Number(args[0]);
      const namePtr = resolveAddress(args[1]);
      const outPtr = resolveAddress(args[2]);

      const isFromAddress = (flags & 4) !== 0;
      if (!isFromAddress && BigInt(namePtr) !== 0n) {
        const moduleName = this.resolveModuleNameSync(namePtr);
        const isTargetModule =
          ProcessCacheAccessor.TARGET_MODULE_NAMES.has(moduleName);

        if (isTargetModule && this.moduleHandleCache.has(moduleName)) {
          const cachedHModule = this.moduleHandleCache.get(moduleName)!;
          const hModuleBuf = Buffer.alloc(8);
          hModuleBuf.writeBigUInt64LE(cachedHModule, 0);
          this.root.writeSync(outPtr, hModuleBuf);
          return 1;
        }

        const result = this.backend.callSync(func, args);
        if (isTargetModule && Number(result) !== 0) {
          const hModuleBuf = this.root.readSync(outPtr, 8);
          const hModule = hModuleBuf.readBigUInt64LE(0);
          this.moduleHandleCache.set(moduleName, hModule);
        }
        return result;
      }
    } else if (funcAddr === getModuleHandleAAddr && args.length >= 1) {
      const namePtr = resolveAddress(args[0]);
      if (BigInt(namePtr) !== 0n) {
        const moduleName = this.resolveModuleNameSync(namePtr);
        const isTargetModule =
          ProcessCacheAccessor.TARGET_MODULE_NAMES.has(moduleName);

        if (isTargetModule && this.moduleHandleCache.has(moduleName)) {
          return this.moduleHandleCache.get(moduleName)!;
        }

        const result = this.backend.callSync(func, args);
        if (isTargetModule && result && Number(result) !== 0) {
          this.moduleHandleCache.set(moduleName, BigInt(result));
        }
        return result;
      }
    }

    return super.callAfterInitSync(func, args);
  }

  protected override async freeAfterInit(
    address: AddressLike,
    size?: number,
    freeType?: number,
  ): Promise<boolean> {
    const addrVal = resolveAddress(address);
    this.writeMemoryCache.delete(addrVal);
    return super.freeAfterInit(address, size, freeType);
  }

  protected override freeAfterInitSync(
    address: AddressLike,
    size?: number,
    freeType?: number,
  ): boolean {
    const addrVal = resolveAddress(address);
    this.writeMemoryCache.delete(addrVal);
    return super.freeAfterInitSync(address, size, freeType);
  }
}
