import { type Pointer, read, toArrayBuffer } from 'bun:ffi';
import {
  type AddressLike,
  NativeMemory,
  setDefaultAccessor,
} from '../pointer.js';
import {
  currentProcessHandle,
  currentProcessId,
  resolveAddress,
} from '../ffi.js';
import { CrtImpl } from '../win/msvcrt.js';
import { Kernel32Impl } from '../win/kernel32.js';
import { MemoryProtection, MemoryState } from '../win/defines.js';
import { MemoryBasicInformation } from '../win/structs.js';
import { Pattern } from '../win/scanner.js';
import type { CMachineCode } from '../cmachinecode.js';
import { RemoteMemoryAccessor } from './remote.js';

/**
 * High-performance Memory Accessor for the local process.
 * Utilizes bun:ffi low-level 'read' namespace for scalar reads.
 * Implements both IMemoryAccessor and ISyncMemoryAccessor to run in hybrid mode.
 */
export class LocalMemoryAccessor extends RemoteMemoryAccessor {
  public readonly isDirectLocal = true;
  private _virtualAllocated = new Set<number>();

  constructor() {
    super(currentProcessId, {
      handle: currentProcessHandle,
      closeHandle: false,
    });
  }

  override readSync(address: AddressLike, size: number, offset = 0): Buffer {
    const addr = resolveAddress(address) + offset;
    if (addr <= 0) return Buffer.alloc(0);
    return Buffer.from(toArrayBuffer(addr as Pointer, 0, size));
  }

  override writeSync(
    address: AddressLike,
    data: Buffer | Uint8Array,
    offset = 0,
  ): number {
    const addr = resolveAddress(address) + offset;
    if (addr <= 0) return 0;
    const dest = new Uint8Array(
      toArrayBuffer(addr as Pointer, 0, data.byteLength),
    );
    dest.set(data);
    return data.byteLength;
  }

  override allocSync(
    size: number,
    address: AddressLike | null = null,
    protection: MemoryProtection = 0x04,
    allocationType: MemoryState = 0x3000,
  ): number {
    const isExecutable = !!(protection & 0xf0);
    if (isExecutable || address !== null) {
      const ptr = Kernel32Impl.VirtualAlloc(
        address ? resolveAddress(address) : 0,
        size,
        allocationType,
        protection,
      );
      if (!ptr || Number(ptr) === 0) {
        throw new Error(`VirtualAlloc failed for size ${size}`);
      }
      this._virtualAllocated.add(Number(ptr));
      return Number(ptr);
    }
    const ptr = CrtImpl.malloc(size);
    if (!ptr) throw new Error(`malloc failed for size ${size}`);
    return Number(ptr);
  }

  override freeSync(
    address: AddressLike,
    _size = 0,
    _freeType: any = 0,
  ): boolean {
    const addrNum = resolveAddress(address);
    if (this._virtualAllocated.has(addrNum)) {
      this._virtualAllocated.delete(addrNum);
      return !!Kernel32Impl.VirtualFree(addrNum, 0, 0x8000); // MEM_RELEASE
    }
    CrtImpl.free(addrNum);
    return true;
  }

  override protectSync(
    address: AddressLike,
    size: number,
    newProtect: MemoryProtection,
  ): MemoryProtection {
    const oldProtect = Buffer.alloc(4);
    const success = Kernel32Impl.VirtualProtect(
      resolveAddress(address),
      size,
      newProtect,
      oldProtect,
    );
    if (!success) return MemoryProtection.NOACCESS;
    return oldProtect.readUInt32LE(0) as MemoryProtection;
  }

  override querySync(address: AddressLike): MemoryBasicInformation {
    const info = new MemoryBasicInformation();
    const result = Kernel32Impl.VirtualQuery(
      resolveAddress(address),
      info,
      info.size,
    );
    if (!result) {
      throw new Error(
        `VirtualQuery failed for address ${resolveAddress(address)}`,
      );
    }
    return info;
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

  // Override reads using bun:ffi's low-level scalar reading (bypass DataView allocation)
  override readInt8Sync(address: AddressLike, offset = 0): number {
    return read.i8((resolveAddress(address) + offset) as Pointer);
  }
  override readUInt8Sync(address: AddressLike, offset = 0): number {
    return read.u8((resolveAddress(address) + offset) as Pointer);
  }
  override readInt16Sync(address: AddressLike, offset = 0): number {
    return read.i16((resolveAddress(address) + offset) as Pointer);
  }
  override readUInt16Sync(address: AddressLike, offset = 0): number {
    return read.u16((resolveAddress(address) + offset) as Pointer);
  }
  override readInt32Sync(address: AddressLike, offset = 0): number {
    return read.i32((resolveAddress(address) + offset) as Pointer);
  }
  override readUInt32Sync(address: AddressLike, offset = 0): number {
    return read.u32((resolveAddress(address) + offset) as Pointer);
  }
  override readInt64Sync(address: AddressLike, offset = 0): bigint {
    return read.i64((resolveAddress(address) + offset) as Pointer);
  }
  override readUInt64Sync(address: AddressLike, offset = 0): bigint {
    return read.u64((resolveAddress(address) + offset) as Pointer);
  }
  override readFloatSync(address: AddressLike, offset = 0): number {
    return read.f32((resolveAddress(address) + offset) as Pointer);
  }
  override readDoubleSync(address: AddressLike, offset = 0): number {
    return read.f64((resolveAddress(address) + offset) as Pointer);
  }
  override readPointerSync(address: AddressLike, offset = 0): number {
    return Number(read.ptr((resolveAddress(address) + offset) as Pointer));
  }

  // Optimized direct scalar writes
  override writeInt8Sync(
    address: AddressLike,
    value: number,
    offset = 0,
  ): number {
    const view = new DataView(
      toArrayBuffer((resolveAddress(address) + offset) as Pointer, 0, 1),
    );
    view.setInt8(0, value);
    return 1;
  }
  override writeUInt8Sync(
    address: AddressLike,
    value: number,
    offset = 0,
  ): number {
    const view = new DataView(
      toArrayBuffer((resolveAddress(address) + offset) as Pointer, 0, 1),
    );
    view.setUint8(0, value);
    return 1;
  }
  override writeInt16Sync(
    address: AddressLike,
    value: number,
    offset = 0,
  ): number {
    const view = new DataView(
      toArrayBuffer((resolveAddress(address) + offset) as Pointer, 0, 2),
    );
    view.setInt16(0, value, true);
    return 2;
  }
  override writeUInt16Sync(
    address: AddressLike,
    value: number,
    offset = 0,
  ): number {
    const view = new DataView(
      toArrayBuffer((resolveAddress(address) + offset) as Pointer, 0, 2),
    );
    view.setUint16(0, value, true);
    return 2;
  }
  override writeInt32Sync(
    address: AddressLike,
    value: number,
    offset = 0,
  ): number {
    const view = new DataView(
      toArrayBuffer((resolveAddress(address) + offset) as Pointer, 0, 4),
    );
    view.setInt32(0, value, true);
    return 4;
  }
  override writeUInt32Sync(
    address: AddressLike,
    value: number,
    offset = 0,
  ): number {
    const view = new DataView(
      toArrayBuffer((resolveAddress(address) + offset) as Pointer, 0, 4),
    );
    view.setUint32(0, value, true);
    return 4;
  }
  override writeInt64Sync(
    address: AddressLike,
    value: bigint | number,
    offset = 0,
  ): number {
    const view = new DataView(
      toArrayBuffer((resolveAddress(address) + offset) as Pointer, 0, 8),
    );
    view.setBigInt64(0, BigInt(value), true);
    return 8;
  }
  override writeUInt64Sync(
    address: AddressLike,
    value: bigint | number,
    offset = 0,
  ): number {
    const view = new DataView(
      toArrayBuffer((resolveAddress(address) + offset) as Pointer, 0, 8),
    );
    view.setBigUint64(0, BigInt(value), true);
    return 8;
  }
  override writeFloatSync(
    address: AddressLike,
    value: number,
    offset = 0,
  ): number {
    const view = new DataView(
      toArrayBuffer((resolveAddress(address) + offset) as Pointer, 0, 4),
    );
    view.setFloat32(0, value, true);
    return 4;
  }
  override writeDoubleSync(
    address: AddressLike,
    value: number,
    offset = 0,
  ): number {
    const view = new DataView(
      toArrayBuffer((resolveAddress(address) + offset) as Pointer, 0, 8),
    );
    view.setFloat64(0, value, true);
    return 8;
  }
  override writePointerSync(
    address: AddressLike,
    value: number | bigint,
    offset = 0,
  ): number {
    const view = new DataView(
      toArrayBuffer((resolveAddress(address) + offset) as Pointer, 0, 8),
    );
    view.setBigUint64(0, BigInt(value), true);
    return 8;
  }

  override machineCodeSync(machineCode: CMachineCode): number {
    return Number(machineCode.ptr);
  }

  override async machineCode(machineCode: CMachineCode): Promise<number> {
    return Number(machineCode.ptr);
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
      let mbi: MemoryBasicInformation;
      try {
        mbi = this.querySync(current);
      } catch {
        // VirtualQuery can fail for restricted address ranges (e.g. the null page on
        // Windows Server 2025 with VBS). Skip forward by the minimum allocation
        // granularity (64 KB) and keep scanning.
        current += 0x10000n;
        continue;
      }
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
          const localBuf = Buffer.from(
            toArrayBuffer(Number(scanStart) as Pointer, 0, scanSize),
          );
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
export const concreteLocalMemoryAccessor: LocalMemoryAccessor =
  new LocalMemoryAccessor();
setDefaultAccessor(concreteLocalMemoryAccessor);
