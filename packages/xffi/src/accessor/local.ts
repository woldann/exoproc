import { type Pointer, toArrayBuffer } from 'bun:ffi';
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
import type { CFunction } from '../cfunction.js';
import type { CMachineCode } from '../cmachinecode.js';
import type { ICallableMemoryAccessor } from '../iaccessor.js';
import type { CCallResult } from '../types.js';
import { CrtImpl } from '../win/msvcrt.js';
import { Kernel32Impl } from '../win/kernel32.js';
import {
  MemoryFreeType,
  MemoryProtection,
  MemoryState,
} from '../win/defines.js';
import { MemoryBasicInformation } from '../win/structs.js';
import { Pattern } from '../win/scanner.js';
import { runInCall } from '../runner-context.js';
import { AbstractMemoryAccessor } from './abstract.js';

/**
 * Clean, pure-async accessor for the current (host) process.
 *
 * Designed around the unified `IMemoryAccessor` / `ICallableMemoryAccessor`
 * contract so `await localMemoryAccessor.run(async () => { ... })` provides
 * the exact same ambient Win32 scope as any remote accessor.
 */
export class LocalMemoryAccessor
  extends AbstractMemoryAccessor
  implements ICallableMemoryAccessor
{
  public readonly handle: AddressLike = currentProcessHandle;
  private readonly virtualAllocated = new Set<number>();

  constructor() {
    super(currentProcessId);
  }

  close(): void {
    // Host pseudo-handle does not need closing.
  }

  override async read(
    address: AddressLike,
    size: number,
    offset = 0,
  ): Promise<Buffer> {
    const addr = resolveAddress(address) + offset;
    if (addr <= 0) return Buffer.alloc(0);
    return Buffer.from(toArrayBuffer(addr as Pointer, 0, size));
  }

  override async write(
    address: AddressLike,
    data: Buffer | Uint8Array,
    offset = 0,
  ): Promise<number> {
    const addr = resolveAddress(address) + offset;
    if (addr <= 0) return 0;
    const dest = new Uint8Array(
      toArrayBuffer(addr as Pointer, 0, data.byteLength),
    );
    dest.set(data);
    return data.byteLength;
  }

  override async alloc(
    size: number,
    address: AddressLike | null = null,
    protection: MemoryProtection = MemoryProtection.READWRITE,
    allocationType: MemoryState = (MemoryState.COMMIT |
      MemoryState.RESERVE) as MemoryState,
  ): Promise<number> {
    return runInCall(() => {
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
        this.virtualAllocated.add(Number(ptr));
        return Number(ptr);
      }
      const ptr = CrtImpl.malloc(size);
      if (!ptr) throw new Error(`malloc failed for size ${size}`);
      return Number(ptr);
    });
  }

  override async free(
    address: AddressLike,
    _size = 0,
    _freeType: MemoryFreeType = MemoryFreeType.RELEASE,
  ): Promise<boolean> {
    return runInCall(() => {
      const addrNum = resolveAddress(address);
      if (this.virtualAllocated.has(addrNum)) {
        this.virtualAllocated.delete(addrNum);
        return !!Kernel32Impl.VirtualFree(addrNum, 0, MemoryFreeType.RELEASE);
      }
      CrtImpl.free(addrNum);
      return true;
    });
  }

  override async protect(
    address: AddressLike,
    size: number,
    newProtect: MemoryProtection,
  ): Promise<MemoryProtection> {
    return runInCall(() => {
      const oldProtect = Buffer.alloc(4);
      const success = Kernel32Impl.VirtualProtect(
        resolveAddress(address),
        size,
        newProtect,
        oldProtect,
      );
      if (!success) return MemoryProtection.NOACCESS;
      return oldProtect.readUInt32LE(0) as MemoryProtection;
    });
  }

  override async query(address: AddressLike): Promise<MemoryBasicInformation> {
    return runInCall(() => {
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
    });
  }

  override async machineCode(machineCode: CMachineCode): Promise<number> {
    return Number(machineCode.ptr);
  }

  async call(func: CFunction, ...args: any[]): Promise<CCallResult> {
    return runInCall(() => {
      if (func && (func as any).localMachineCode) {
        return (func as any).localMachineCode(...args);
      }
      return func(...args);
    });
  }

  override async *scan(
    address: AddressLike,
    size: number,
    pattern: Pattern | string,
  ): AsyncGenerator<NativeMemory> {
    const pat = typeof pattern === 'string' ? new Pattern(pattern) : pattern;
    const startAddr = BigInt(resolveAddress(address));
    const end = startAddr + BigInt(size);
    let current = startAddr;

    while (current < end) {
      let mbi: MemoryBasicInformation;
      try {
        mbi = await this.query(current);
      } catch {
        // Restricted ranges (e.g. null page with VBS) fail VirtualQuery -- step 64 KB.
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

export const concreteLocalMemoryAccessor = new LocalMemoryAccessor();
setDefaultAccessor(concreteLocalMemoryAccessor);
