import { type AddressLike, NativeMemory } from '../pointer.js';
import { resolveAddress } from '../ffi.js';
import { Kernel32Impl } from '../win/kernel32.js';
import { MemoryBasicInformation } from '../win/structs.js';
import {
  MemoryFreeType,
  MemoryProtection,
  MemoryState,
} from '../win/defines.js';
import { Pattern } from '../win/scanner.js';
import type { CMachineCode } from '../cmachinecode.js';
import type { ISyncMemoryAccessor } from '../iaccessor.js';
import { AbstractSyncMemoryAccessor } from './abstract.js';

export class RemoteMemoryAccessor
  extends AbstractSyncMemoryAccessor
  implements ISyncMemoryAccessor
{
  public readonly handle: AddressLike;

  protected readonly ownsHandle: boolean;

  constructor(
    processId: number,
    options: {
      handle?: AddressLike;
      access?: number;
      inheritHandle?: boolean;
      closeHandle?: boolean;
    } = {},
  ) {
    super(processId);
    this.ownsHandle = options.closeHandle ?? true;

    if (processId === -1 || processId === -2) {
      this.handle = 0;
    } else if (options.handle !== undefined) {
      this.handle = options.handle;
    } else {
      const access =
        options.access ?? 0x0002 | 0x0008 | 0x0010 | 0x0020 | 0x0400;
      const inheritHandle = options.inheritHandle ? 1 : 0;
      const openedHandle = Kernel32Impl.OpenProcess(
        access,
        inheritHandle,
        processId,
      );
      if (!openedHandle) {
        throw new Error(`OpenProcess failed for processId ${processId}`);
      }
      this.handle = openedHandle;
    }
  }

  close(): void {
    if (this.ownsHandle && this.handle) {
      Kernel32Impl.CloseHandle(this.handle);
    }
  }

  readSync(address: AddressLike, size: number, offset = 0): Buffer {
    const source = resolveAddress(address) + offset;
    const buffer = Buffer.alloc(size);
    const bytesRead = Buffer.alloc(8);
    const success = Kernel32Impl.ReadProcessMemory(
      this.handle,
      source,
      buffer,
      size,
      bytesRead,
    );

    if (!success) {
      return Buffer.alloc(0);
    }

    const readSize = Number(bytesRead.readBigUInt64LE(0));
    return readSize >= size ? buffer : buffer.subarray(0, readSize);
  }

  writeSync(
    address: AddressLike,
    data: Buffer | Uint8Array,
    offset = 0,
  ): number {
    const destination = resolveAddress(address) + offset;
    const source = data instanceof Buffer ? data : Buffer.from(data);
    const bytesWritten = Buffer.alloc(8);
    const success = Kernel32Impl.WriteProcessMemory(
      this.handle,
      destination,
      source,
      source.byteLength,
      bytesWritten,
    );
    if (!success) {
      return 0;
    }
    return Number(bytesWritten.readBigUInt64LE(0));
  }

  allocSync(
    size: number | any,
    address: AddressLike | null = null,
    protection: any = 0x04,
    allocationType: any = 0x3000,
  ): AddressLike {
    const allocSize = typeof size === 'number' ? size : Number(size); // simplify sizeof assumption
    const pointer = Kernel32Impl.VirtualAllocEx(
      this.handle,
      address,
      allocSize,
      allocationType,
      protection,
    );
    if (!pointer) {
      throw new Error(`VirtualAllocEx failed for size ${allocSize}`);
    }
    return pointer;
  }

  freeSync(
    address: AddressLike,
    size = 0,
    freeType: MemoryFreeType = MemoryFreeType.DECOMMIT,
  ): boolean {
    return !!Kernel32Impl.VirtualFreeEx(
      this.handle,
      resolveAddress(address),
      size,
      freeType,
    );
  }

  protectSync(
    address: AddressLike,
    size: number,
    newProtect: MemoryProtection,
  ): MemoryProtection {
    const oldProtect = Buffer.alloc(4);
    const success = Kernel32Impl.VirtualProtectEx(
      this.handle,
      resolveAddress(address),
      size,
      newProtect,
      oldProtect,
    );
    if (!success) return MemoryProtection.NOACCESS;
    return oldProtect.readUInt32LE(0) as MemoryProtection;
  }

  querySync(address: AddressLike): MemoryBasicInformation {
    const info = new MemoryBasicInformation();
    const result = Kernel32Impl.VirtualQueryEx(
      this.handle,
      resolveAddress(address),
      info,
      info.size,
    );
    if (!result) {
      throw new Error(
        `VirtualQueryEx failed for address ${resolveAddress(address)}`,
      );
    }

    return info;
  }

  // --- Asynchronous Implementations delegating to the *Sync methods ---
  override async read(
    address: AddressLike,
    size: number,
    offset = 0,
  ): Promise<Buffer> {
    return this.readSync(address, size, offset);
  }

  override async write(
    address: AddressLike,
    data: Buffer | Uint8Array,
    offset = 0,
  ): Promise<number> {
    return this.writeSync(address, data, offset);
  }

  override async alloc(
    size: number,
    address: AddressLike | null = null,
    protection: MemoryProtection = MemoryProtection.READWRITE,
    allocationType: MemoryState = (MemoryState.COMMIT |
      MemoryState.RESERVE) as MemoryState,
  ): Promise<AddressLike> {
    return this.allocSync(size, address, protection, allocationType);
  }

  override async free(
    address: AddressLike,
    size = 0,
    freeType: MemoryFreeType = MemoryFreeType.DECOMMIT,
  ): Promise<boolean> {
    return this.freeSync(address, size, freeType);
  }

  override async protect(
    address: AddressLike,
    size: number,
    newProtect: MemoryProtection,
  ): Promise<MemoryProtection> {
    return this.protectSync(address, size, newProtect);
  }

  override async query(address: AddressLike): Promise<MemoryBasicInformation> {
    return this.querySync(address);
  }

  override machineCodeSync(machineCode: CMachineCode): number {
    if (
      typeof machineCode.shouldCloneForAccessor === 'function' &&
      !machineCode.shouldCloneForAccessor(this)
    ) {
      return machineCode.address;
    }
    const size = machineCode.size;
    const bytes = Array.isArray(machineCode.bytes)
      ? new Uint8Array(machineCode.bytes)
      : machineCode.bytes;
    const remoteAddr = this.allocSync(
      size,
      null,
      0x40, // EXECUTE_READWRITE
      0x3000, // COMMIT | RESERVE
    );
    this.writeSync(remoteAddr, bytes);
    return Number(remoteAddr);
  }

  override async machineCode(machineCode: CMachineCode): Promise<number> {
    if (
      typeof machineCode.shouldCloneForAccessor === 'function' &&
      !machineCode.shouldCloneForAccessor(this)
    ) {
      return machineCode.address;
    }
    const size = machineCode.size;
    const bytes = Array.isArray(machineCode.bytes)
      ? new Uint8Array(machineCode.bytes)
      : machineCode.bytes;
    const remoteAddr = await this.alloc(
      size,
      null,
      0x40, // EXECUTE_READWRITE
      0x3000, // COMMIT | RESERVE
    );
    await this.write(remoteAddr, bytes);
    return Number(remoteAddr);
  }

  override *scanSync(
    address: AddressLike,
    size: number,
    pattern: Pattern | string,
  ): Generator<NativeMemory> {
    const pat = typeof pattern === 'string' ? new Pattern(pattern) : pattern;
    const startAddr = BigInt(resolveAddress(address));
    const end = startAddr + BigInt(size);
    let current = startAddr;

    while (current < end) {
      const mbi = this.querySync(current);
      const regionBase = BigInt(resolveAddress(mbi.BaseAddress));
      const regionSize = BigInt(mbi.RegionSize);
      const regionEnd = regionBase + regionSize;
      const isReadable =
        mbi.State === MemoryState.COMMIT &&
        !(mbi.Protect & MemoryProtection.GUARD) &&
        !!(mbi.Protect & pat.protect);

      if (isReadable) {
        const scanStart = current > regionBase ? current : regionBase;
        const scanEnd = end < regionEnd ? end : regionEnd;
        const scanSize = Number(scanEnd - scanStart);
        if (scanSize >= pat.length) {
          const localBuf = this.readSync(scanStart, scanSize);
          const needle = pat.bytes;
          let pos = 0;
          while (pos <= localBuf.length - pat.length) {
            const idx = localBuf.indexOf(needle, pos);
            if (idx === -1) break;
            yield new NativeMemory(scanStart + BigInt(idx), pat.length);
            pos = idx + 1;
          }
        }
      }
      if (regionEnd <= current) break;
      current = regionEnd;
    }
  }
}
