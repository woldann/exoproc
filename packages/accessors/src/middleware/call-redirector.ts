import {
  type AddressLike,
  type AllocNearOptions,
  AllocNearRangeError,
  alignUp,
  type CCallResult,
  type CFunction,
  type CMachineCode,
  computeNearAllocRange,
  DEFAULT_MACHINECODE_ALIGNMENT,
  freeRegionCandidate,
  isModuleLoadedInProcess,
  isModuleLoadedInProcessSync,
  Kernel32Impl,
  MemoryBasicInformation,
  MemoryFreeType,
  MemoryProtection,
  MemoryState,
  MiddlewareAccessor,
  MsvcrtImpl,
  MsvcrtLibrary,
  resolveAddress,
  type CTypeOrString,
  normalizeType,
} from 'bun-xffi';

/**
 * Advanced Middleware Accessor that redirects virtual memory operations
 * (alloc, free, protect, query) to run inside the target process's context via the call method.
 * This performs memory operations directly in the target process's thread context, optimizing access and avoiding cross-process overhead.
 */
export class CallRedirectorAccessor extends MiddlewareAccessor {
  override async alloc(
    size: number,
    address: AddressLike | null = null,
    protection: number = MemoryProtection.READWRITE,
    allocationType: number = MemoryState.COMMIT | MemoryState.RESERVE,
  ): Promise<AddressLike> {
    const addressVal = address ? resolveAddress(address) : 0;
    const result = await this.root.call(
      Kernel32Impl.VirtualAlloc,
      addressVal,
      size,
      allocationType,
      protection,
    );
    if (!result || Number(result) === 0) {
      throw new Error(`VirtualAlloc failed in remote process for size ${size}`);
    }
    return result;
  }

  override allocSync(
    size: number,
    address: AddressLike | null = null,
    protection: number = MemoryProtection.READWRITE,
    allocationType: number = MemoryState.COMMIT | MemoryState.RESERVE,
  ): AddressLike {
    const addressVal = address ? resolveAddress(address) : 0;
    const result = this.root.callSync(
      Kernel32Impl.VirtualAlloc,
      addressVal,
      size,
      allocationType,
      protection,
    );
    if (!result || Number(result) === 0) {
      throw new Error(`VirtualAlloc failed in remote process for size ${size}`);
    }
    return result;
  }

  override async free(
    address: AddressLike,
    size = 0,
    freeType: number = MemoryFreeType.RELEASE,
  ): Promise<boolean> {
    const success = await this.root.call(
      Kernel32Impl.VirtualFree,
      resolveAddress(address),
      size,
      freeType,
    );
    return success !== 0 && success !== false;
  }

  override freeSync(
    address: AddressLike,
    size = 0,
    freeType: number = MemoryFreeType.RELEASE,
  ): boolean {
    const success = this.root.callSync(
      Kernel32Impl.VirtualFree,
      resolveAddress(address),
      size,
      freeType,
    );
    return success !== 0 && success !== false;
  }

  override async protect(
    address: AddressLike,
    size: number,
    newProtect: number,
  ): Promise<number> {
    // Allocate a temporary 4-byte buffer in the target process using root.alloc
    // to store the old protection value returned by VirtualProtect
    const tempAddr = await this.root.alloc(4);
    try {
      const success = await this.root.call(
        Kernel32Impl.VirtualProtect,
        resolveAddress(address),
        size,
        newProtect,
        tempAddr,
      );
      if (!success || success === 0) {
        throw new Error(
          `VirtualProtect failed in remote process at address ${resolveAddress(address)}`,
        );
      }
      const oldProtect = await this.root.readUInt32(tempAddr);
      return oldProtect;
    } finally {
      await this.root.free(tempAddr);
    }
  }

  override protectSync(
    address: AddressLike,
    size: number,
    newProtect: number,
  ): number {
    // Sync twin of protect() -- see its comment for the temp-buffer rationale.
    const tempAddr = this.root.allocSync(4);
    try {
      const success = this.root.callSync(
        Kernel32Impl.VirtualProtect,
        resolveAddress(address),
        size,
        newProtect,
        tempAddr,
      );
      if (!success || success === 0) {
        throw new Error(
          `VirtualProtect failed in remote process at address ${resolveAddress(address)}`,
        );
      }
      return this.root.readUInt32Sync(tempAddr);
    } finally {
      this.root.freeSync(tempAddr);
    }
  }

  private async queryWithBuffer(
    address: AddressLike,
    tempAddr: AddressLike,
    info: MemoryBasicInformation,
  ): Promise<MemoryBasicInformation> {
    const bytesReturned = await this.root.call(
      Kernel32Impl.VirtualQuery,
      resolveAddress(address),
      tempAddr,
      info.size,
    );
    if (!bytesReturned || Number(bytesReturned) === 0) {
      throw new Error(
        `VirtualQuery failed in remote process at address ${resolveAddress(address)}`,
      );
    }
    const buffer = await this.root.read(tempAddr, info.size);
    info.writeSync(buffer, 0);
    return info;
  }

  private queryWithBufferSync(
    address: AddressLike,
    tempAddr: AddressLike,
    info: MemoryBasicInformation,
  ): MemoryBasicInformation {
    const bytesReturned = this.root.callSync(
      Kernel32Impl.VirtualQuery,
      resolveAddress(address),
      tempAddr,
      info.size,
    );
    if (!bytesReturned || Number(bytesReturned) === 0) {
      throw new Error(
        `VirtualQuery failed in remote process at address ${resolveAddress(address)}`,
      );
    }
    const buffer = this.root.readSync(tempAddr, info.size);
    info.writeSync(buffer, 0);
    return info;
  }

  override async query(address: AddressLike): Promise<MemoryBasicInformation> {
    const info = new MemoryBasicInformation();
    // Allocate a temporary 48-byte buffer in the target process using root.alloc
    // to store the MEMORY_BASIC_INFORMATION structure
    const tempAddr = await this.root.alloc(info.size);
    try {
      return await this.queryWithBuffer(address, tempAddr, info);
    } finally {
      await this.root.free(tempAddr);
    }
  }

  override querySync(address: AddressLike): MemoryBasicInformation {
    // Sync twin of query() -- see its comment for the temp-buffer rationale.
    const info = new MemoryBasicInformation();
    const tempAddr = this.root.allocSync(info.size);
    try {
      return this.queryWithBufferSync(address, tempAddr, info);
    } finally {
      this.root.freeSync(tempAddr);
    }
  }

  /**
   * Same principle as this class's alloc/free/protect/query: the *target*
   * process does the work itself via `call` (in-process VirtualQuery /
   * VirtualAlloc), not VirtualQueryEx/VirtualAllocEx reaching in from ours.
   *
   * Reuses a single 48-byte remote MEMORY_BASIC_INFORMATION buffer across the
   * entire walk (instead of allocating and freeing it on every region probe).
   */
  override async allocNear(
    target: AddressLike,
    size: number,
    options: AllocNearOptions = {},
  ): Promise<AddressLike> {
    const range = computeNearAllocRange(target, options);
    const protection = options.protection ?? MemoryProtection.EXECUTE_READWRITE;
    const allocationType = (MemoryState.COMMIT |
      MemoryState.RESERVE) as MemoryState;

    const tryRegion = async (
      info: MemoryBasicInformation,
    ): Promise<AddressLike | null> => {
      const candidate = freeRegionCandidate(info, size, range);
      if (candidate === null) return null;
      try {
        return await this.alloc(size, candidate, protection, allocationType);
      } catch {
        // Region got claimed/rejected between query and alloc -- skip it.
        return null;
      }
    };

    const info = new MemoryBasicInformation();
    const tempAddr = await this.root.alloc(info.size);
    try {
      // Probe the target's own region once, then walk outward from its edges.
      // Check upward first: VirtualAlloc usually leaves free address space
      // immediately above newly mapped regions, whereas walking downward
      // can hit thousands of 4 KB committed pages one by one.
      const first = await this.queryWithBuffer(range.target, tempAddr, info);
      const firstHit = await tryRegion(first);
      if (firstHit !== null) return firstHit;
      const firstBase = BigInt(resolveAddress(first.BaseAddress));
      const firstSize = BigInt(first.RegionSize) || 0x10000n;
      const firstAllocBase = BigInt(resolveAddress(first.AllocationBase));

      // Upward: each VirtualQuery jumps to the first address past the last region.
      let cursor = firstBase + firstSize;
      while (cursor <= range.maxAddr) {
        await this.queryWithBuffer(cursor, tempAddr, info);
        const hit = await tryRegion(info);
        if (hit !== null) return hit;
        const base = BigInt(resolveAddress(info.BaseAddress));
        const regionSize = BigInt(info.RegionSize) || 0x10000n;
        const next = base + regionSize;
        if (next <= cursor) break; // no upward progress -- stop
        cursor = next;
      }

      // Downward: skip entire allocations via AllocationBase when committed/reserved.
      const downStart =
        firstAllocBase > 0n && firstAllocBase <= firstBase
          ? firstAllocBase
          : firstBase;
      cursor = downStart - 1n;
      while (cursor >= range.minAddr) {
        await this.queryWithBuffer(cursor, tempAddr, info);
        const hit = await tryRegion(info);
        if (hit !== null) return hit;
        const base = BigInt(resolveAddress(info.BaseAddress));
        const allocBase = BigInt(resolveAddress(info.AllocationBase));
        const stepBase = allocBase > 0n && allocBase <= base ? allocBase : base;
        const next = stepBase - 1n;
        if (next >= cursor) break; // no downward progress -- stop
        cursor = next;
      }
    } finally {
      await this.root.free(tempAddr);
    }

    throw new AllocNearRangeError(range.target, range.maxDistance);
  }

  override allocNearSync(
    target: AddressLike,
    size: number,
    options: AllocNearOptions = {},
  ): AddressLike {
    // Sync twin of allocNear() -- reuses a single remote temp buffer across probes.
    const range = computeNearAllocRange(target, options);
    const protection = options.protection ?? MemoryProtection.EXECUTE_READWRITE;
    const allocationType = (MemoryState.COMMIT |
      MemoryState.RESERVE) as MemoryState;

    const tryRegion = (info: MemoryBasicInformation): AddressLike | null => {
      const candidate = freeRegionCandidate(info, size, range);
      if (candidate === null) return null;
      try {
        return this.allocSync(size, candidate, protection, allocationType);
      } catch {
        return null;
      }
    };

    const info = new MemoryBasicInformation();
    const tempAddr = this.root.allocSync(info.size);
    try {
      const first = this.queryWithBufferSync(range.target, tempAddr, info);
      const firstHit = tryRegion(first);
      if (firstHit !== null) return firstHit;
      const firstBase = BigInt(resolveAddress(first.BaseAddress));
      const firstSize = BigInt(first.RegionSize) || 0x10000n;
      const firstAllocBase = BigInt(resolveAddress(first.AllocationBase));

      let cursor = firstBase + firstSize;
      while (cursor <= range.maxAddr) {
        this.queryWithBufferSync(cursor, tempAddr, info);
        const hit = tryRegion(info);
        if (hit !== null) return hit;
        const base = BigInt(resolveAddress(info.BaseAddress));
        const regionSize = BigInt(info.RegionSize) || 0x10000n;
        const next = base + regionSize;
        if (next <= cursor) break;
        cursor = next;
      }

      const downStart =
        firstAllocBase > 0n && firstAllocBase <= firstBase
          ? firstAllocBase
          : firstBase;
      cursor = downStart - 1n;
      while (cursor >= range.minAddr) {
        this.queryWithBufferSync(cursor, tempAddr, info);
        const hit = tryRegion(info);
        if (hit !== null) return hit;
        const base = BigInt(resolveAddress(info.BaseAddress));
        const allocBase = BigInt(resolveAddress(info.AllocationBase));
        const stepBase = allocBase > 0n && allocBase <= base ? allocBase : base;
        const next = stepBase - 1n;
        if (next >= cursor) break;
        cursor = next;
      }
    } finally {
      this.root.freeSync(tempAddr);
    }

    throw new AllocNearRangeError(range.target, range.maxDistance);
  }
}

/**
 * Indirect variant of CallRedirectorAccessor that redirects read-write memory allocations
 * to malloc on the process's CRT heap instead of VirtualAlloc.
 * It tracks these heap allocations locally and intercepts free, protect, and query operations
 * on them to optimize compatibility with external diagnostic and memory analysis tools.
 */
export class IndirectCallRedirectorAccessor extends CallRedirectorAccessor {
  private readonly mallocs = new Map<number, number>(); // Map<address, size>

  private findMallocBlock(
    address: number,
  ): { base: number; size: number } | null {
    for (const [base, size] of this.mallocs.entries()) {
      if (address >= base && address < base + size) {
        return { base, size };
      }
    }
    return null;
  }

  /** Shared by query()/querySync() -- pure, no I/O, so no need for two copies. */
  private buildMallocBlockInfo(block: {
    base: number;
    size: number;
  }): MemoryBasicInformation {
    const info = new MemoryBasicInformation();
    info.assign({
      BaseAddress: block.base,
      AllocationBase: block.base,
      AllocationProtect: MemoryProtection.READWRITE,
      PartitionId: 0,
      RegionSize: BigInt(block.size),
      State: MemoryState.COMMIT,
      Protect: MemoryProtection.READWRITE,
      Type: 0x20000, // MEM_PRIVATE
    } as any);
    return info;
  }

  private hasMsvcrt: boolean | null = null;

  private async checkMsvcrt(): Promise<boolean> {
    if (this.hasMsvcrt !== null) return this.hasMsvcrt;
    const msvcrtBase = MsvcrtLibrary.baseAddress;
    if (msvcrtBase.isNull() || Number(msvcrtBase) === 0) {
      this.hasMsvcrt = false;
      return false;
    }
    this.hasMsvcrt = await isModuleLoadedInProcess(this.root, msvcrtBase);
    return this.hasMsvcrt;
  }

  private checkMsvcrtSync(): boolean {
    if (this.hasMsvcrt !== null) return this.hasMsvcrt;
    const msvcrtBase = MsvcrtLibrary.baseAddress;
    if (msvcrtBase.isNull() || Number(msvcrtBase) === 0) {
      this.hasMsvcrt = false;
      return false;
    }
    this.hasMsvcrt = isModuleLoadedInProcessSync(this.root, msvcrtBase);
    return this.hasMsvcrt;
  }

  override async alloc(
    size: number,
    address: AddressLike | null = null,
    protection: number = MemoryProtection.READWRITE,
    allocationType: number = MemoryState.COMMIT | MemoryState.RESERVE,
  ): Promise<AddressLike> {
    // If it's standard READWRITE memory without a specific requested address, use malloc for maximum redirection!
    if (
      protection === MemoryProtection.READWRITE &&
      (address === null || address === undefined)
    ) {
      try {
        if (await this.checkMsvcrt()) {
          const result = await this.root.call(MsvcrtImpl.malloc, size);
          if (result && Number(result) !== 0) {
            const allocatedAddr = Number(result);
            this.mallocs.set(allocatedAddr, size);
            return allocatedAddr;
          }
        }
      } catch {
        // Fallback to VirtualAlloc if msvcrt.dll malloc is not available in target process
      }
    }

    // Otherwise, fall back to VirtualAlloc (e.g. for executable memory blocks or if msvcrt not loaded)
    return super.alloc(size, address, protection, allocationType);
  }

  override allocSync(
    size: number,
    address: AddressLike | null = null,
    protection: number = MemoryProtection.READWRITE,
    allocationType: number = MemoryState.COMMIT | MemoryState.RESERVE,
  ): AddressLike {
    if (
      protection === MemoryProtection.READWRITE &&
      (address === null || address === undefined)
    ) {
      try {
        if (this.checkMsvcrtSync()) {
          const result = this.root.callSync(MsvcrtImpl.malloc, size);
          if (result && Number(result) !== 0) {
            const allocatedAddr = Number(result);
            this.mallocs.set(allocatedAddr, size);
            return allocatedAddr;
          }
        }
      } catch {
        // Fallback to VirtualAlloc if msvcrt.dll malloc is not available in target process
      }
    }

    return super.allocSync(size, address, protection, allocationType);
  }

  override async free(
    address: AddressLike,
    size = 0,
    freeType: number = MemoryFreeType.RELEASE,
  ): Promise<boolean> {
    const addrVal = Number(resolveAddress(address));
    if (this.mallocs.has(addrVal)) {
      await this.root.call(MsvcrtImpl.free, addrVal);
      this.mallocs.delete(addrVal);
      return true;
    }
    return super.free(address, size, freeType);
  }

  override freeSync(
    address: AddressLike,
    size = 0,
    freeType: number = MemoryFreeType.RELEASE,
  ): boolean {
    const addrVal = Number(resolveAddress(address));
    if (this.mallocs.has(addrVal)) {
      this.root.callSync(MsvcrtImpl.free, addrVal);
      this.mallocs.delete(addrVal);
      return true;
    }
    return super.freeSync(address, size, freeType);
  }

  override async protect(
    address: AddressLike,
    size: number,
    newProtect: number,
  ): Promise<number> {
    const addrVal = Number(resolveAddress(address));
    const block = this.findMallocBlock(addrVal);
    if (block) {
      if (newProtect !== MemoryProtection.READWRITE) {
        throw new Error(
          `Cannot change protection of indirect heap block at 0x${addrVal.toString(16)} to ${newProtect}. Only READWRITE is allowed.`,
        );
      }
      return MemoryProtection.READWRITE; // Already READWRITE
    }
    return super.protect(address, size, newProtect);
  }

  override protectSync(
    address: AddressLike,
    size: number,
    newProtect: number,
  ): number {
    const addrVal = Number(resolveAddress(address));
    const block = this.findMallocBlock(addrVal);
    if (block) {
      if (newProtect !== MemoryProtection.READWRITE) {
        throw new Error(
          `Cannot change protection of indirect heap block at 0x${addrVal.toString(16)} to ${newProtect}. Only READWRITE is allowed.`,
        );
      }
      return MemoryProtection.READWRITE;
    }
    return super.protectSync(address, size, newProtect);
  }

  override async query(address: AddressLike): Promise<MemoryBasicInformation> {
    const addrVal = Number(resolveAddress(address));
    const block = this.findMallocBlock(addrVal);
    if (block) {
      return this.buildMallocBlockInfo(block);
    }
    return super.query(address);
  }

  override querySync(address: AddressLike): MemoryBasicInformation {
    const addrVal = Number(resolveAddress(address));
    const block = this.findMallocBlock(addrVal);
    if (block) {
      return this.buildMallocBlockInfo(block);
    }
    return super.querySync(address);
  }
}

/**
 * Middleware Accessor that automatically intercepts call arguments,
 * marshals complex types (strings, buffers) to remotely allocated memory blocks,
 * executes the native call, and cleans up the temporary allocations.
 */
export class MarshallingCallableAccessor extends MiddlewareAccessor {
  /**
   * Shared by call()/callSync() -- pure decision of "does this argument need
   * marshalling to a remote buffer, and if so, what bytes and whether to copy
   * remote modifications back to the caller's buffer/struct after the call".
   */
  private static marshalInfo(
    funcName: string | undefined,
    type: CTypeOrString | undefined | null,
    val: any,
  ): { buf: Buffer; writeBackTarget?: Buffer } | null {
    const normType = normalizeType(type);
    if (normType === 'cstring' && typeof val === 'string') {
      return { buf: Buffer.from(val + '\0', 'utf8') };
    }
    if (normType === 'cwstring' && typeof val === 'string') {
      return { buf: Buffer.from(val + '\0', 'utf16le') };
    }
    if (
      typeof val === 'string' &&
      (normType === 'ptr' ||
        normType === 'i64' ||
        normType === 'u64' ||
        normType === 'usize' ||
        normType === 'size_t')
    ) {
      const trimmed = val.trim();
      if (!/^-?0x[0-9a-fA-F]+$/.test(trimmed)) {
        const isAnsi = funcName ? funcName.endsWith('A') : false;
        return {
          buf: Buffer.from(val + '\0', isAnsi ? 'utf8' : 'utf16le'),
        };
      }
    }
    if (val && typeof val === 'object') {
      if (Buffer.isBuffer(val)) {
        return { buf: val, writeBackTarget: val };
      }
      if (Buffer.isBuffer((val as any)._backingBuffer)) {
        const backing = (val as any)._backingBuffer as Buffer;
        return { buf: backing, writeBackTarget: backing };
      }
      if (ArrayBuffer.isView(val)) {
        const viewBuf = Buffer.from(val.buffer, val.byteOffset, val.byteLength);
        return { buf: viewBuf, writeBackTarget: viewBuf };
      }
    }
    return null;
  }

  override async call(func: CFunction, ...args: any[]): Promise<CCallResult> {
    const modifiedArgs = [...args];
    const tempAllocations: {
      address: number;
      size: number;
      writeBackTarget?: Buffer;
    }[] = [];

    try {
      const signatureArgs = func.args || [];
      const totalArgs = Math.max(signatureArgs.length, args.length);
      for (let i = 0; i < totalArgs; i++) {
        const info = MarshallingCallableAccessor.marshalInfo(
          func.name,
          signatureArgs[i] || '',
          args[i],
        );
        if (!info) {
          if (
            typeof args[i] === 'string' &&
            /^-?0x[0-9a-fA-F]+$/.test(args[i].trim())
          ) {
            modifiedArgs[i] = Number(BigInt(args[i].trim()));
          }
          continue;
        }
        const allocLen = Math.max(info.buf.length, 1);
        const remoteAddr = Number(await this.root.alloc(allocLen));
        if (info.buf.length > 0) {
          await this.root.write(remoteAddr, info.buf);
        }
        tempAllocations.push({
          address: remoteAddr,
          size: allocLen,
          writeBackTarget: info.writeBackTarget,
        });
        modifiedArgs[i] = remoteAddr;
      }

      const result = await this.backend.call(func, ...modifiedArgs);

      for (const alloc of tempAllocations) {
        if (alloc.writeBackTarget && alloc.writeBackTarget.length > 0) {
          try {
            const remoteBytes = await this.root.read(
              alloc.address,
              alloc.writeBackTarget.length,
            );
            if (remoteBytes && remoteBytes.length > 0) {
              remoteBytes.copy(
                alloc.writeBackTarget,
                0,
                0,
                Math.min(remoteBytes.length, alloc.writeBackTarget.length),
              );
            }
          } catch {
            // ignore write-back errors
          }
        }
      }

      return result;
    } finally {
      for (const alloc of tempAllocations) {
        try {
          await this.root.free(alloc.address, alloc.size);
        } catch {
          // ignore cleanup errors
        }
      }
    }
  }

  override callSync(func: CFunction, ...args: any[]): CCallResult {
    const modifiedArgs = [...args];
    const tempAllocations: {
      address: number;
      size: number;
      writeBackTarget?: Buffer;
    }[] = [];

    try {
      const signatureArgs = func.args || [];
      const totalArgs = Math.max(signatureArgs.length, args.length);
      for (let i = 0; i < totalArgs; i++) {
        const info = MarshallingCallableAccessor.marshalInfo(
          func.name,
          signatureArgs[i] || '',
          args[i],
        );
        if (!info) {
          if (
            typeof args[i] === 'string' &&
            /^-?0x[0-9a-fA-F]+$/.test(args[i].trim())
          ) {
            modifiedArgs[i] = Number(BigInt(args[i].trim()));
          }
          continue;
        }
        const allocLen = Math.max(info.buf.length, 1);
        const remoteAddr = Number(this.root.allocSync(allocLen));
        if (info.buf.length > 0) {
          this.root.writeSync(remoteAddr, info.buf);
        }
        tempAllocations.push({
          address: remoteAddr,
          size: allocLen,
          writeBackTarget: info.writeBackTarget,
        });
        modifiedArgs[i] = remoteAddr;
      }

      const result = this.backend.callSync(func, ...modifiedArgs);

      for (const alloc of tempAllocations) {
        if (alloc.writeBackTarget && alloc.writeBackTarget.length > 0) {
          try {
            const remoteBytes = this.root.readSync(
              alloc.address,
              alloc.writeBackTarget.length,
            );
            if (remoteBytes && remoteBytes.length > 0) {
              remoteBytes.copy(
                alloc.writeBackTarget,
                0,
                0,
                Math.min(remoteBytes.length, alloc.writeBackTarget.length),
              );
            }
          } catch {
            // ignore write-back errors
          }
        }
      }

      return result;
    } finally {
      for (const alloc of tempAllocations) {
        try {
          this.root.freeSync(alloc.address, alloc.size);
        } catch {
          // ignore cleanup errors
        }
      }
    }
  }
}

export class MachineCodePoolMiddleware extends MiddlewareAccessor {
  private blocks: { address: number; size: number; used: number }[] = [];
  private alignment = DEFAULT_MACHINECODE_ALIGNMENT;
  private defaultBlockSize = 4096;

  /**
   * Shared by getOrAllocBlock()/getOrAllocBlockSync() -- pure scan for
   * existing space, no I/O, so no need for two copies. `null` means the
   * caller must allocate a fresh block itself (the only part that needs I/O).
   */
  private findBlockWithSpace(
    needed: number,
  ): { address: number; offset: number; blockIdx: number } | null {
    for (let i = 0; i < this.blocks.length; i++) {
      const block = this.blocks[i]!;
      const alignedUsed = alignUp(block.used, this.alignment);
      if (block.size - alignedUsed >= needed) {
        return { address: block.address, offset: alignedUsed, blockIdx: i };
      }
    }
    return null;
  }

  private async getOrAllocBlock(
    needed: number,
  ): Promise<{ address: number; offset: number; blockIdx: number }> {
    const existing = this.findBlockWithSpace(needed);
    if (existing) return existing;
    const blockSize = Math.max(this.defaultBlockSize, needed);
    const blockAddr = await this.root.alloc(
      blockSize,
      null,
      MemoryProtection.EXECUTE_READWRITE,
    );
    const address = Number(resolveAddress(blockAddr));
    this.blocks.push({ address, size: blockSize, used: 0 });
    return { address, offset: 0, blockIdx: this.blocks.length - 1 };
  }

  private getOrAllocBlockSync(needed: number): {
    address: number;
    offset: number;
    blockIdx: number;
  } {
    const existing = this.findBlockWithSpace(needed);
    if (existing) return existing;
    const blockSize = Math.max(this.defaultBlockSize, needed);
    const blockAddr = this.root.allocSync(
      blockSize,
      null,
      MemoryProtection.EXECUTE_READWRITE,
    );
    const address = Number(resolveAddress(blockAddr));
    this.blocks.push({ address, size: blockSize, used: 0 });
    return { address, offset: 0, blockIdx: this.blocks.length - 1 };
  }

  override async machineCode(machineCode: CMachineCode): Promise<number> {
    const size = machineCode.size;
    const bytes = Array.isArray(machineCode.bytes)
      ? new Uint8Array(machineCode.bytes)
      : machineCode.bytes;
    const { address, offset, blockIdx } = await this.getOrAllocBlock(size);
    const targetAddr = address + offset;
    await this.root.write(targetAddr, bytes);
    this.blocks[blockIdx]!.used = offset + size;
    return targetAddr;
  }

  override machineCodeSync(machineCode: CMachineCode): number {
    const size = machineCode.size;
    const bytes = Array.isArray(machineCode.bytes)
      ? new Uint8Array(machineCode.bytes)
      : machineCode.bytes;
    const { address, offset, blockIdx } = this.getOrAllocBlockSync(size);
    const targetAddr = address + offset;
    this.root.writeSync(targetAddr, bytes);
    this.blocks[blockIdx]!.used = offset + size;
    return targetAddr;
  }
}
