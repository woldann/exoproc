import { type AddressLike, NativeMemory } from '../pointer.js';
import { currentProcessId, resolveAddress } from '../ffi.js';
import { runOn, runOnSync } from '../runner-context.js';
import type {
  AllocNearOptions,
  IMemoryAccessor,
  ISyncMemoryAccessor,
} from '../iaccessor.js';
import {
  MemoryFreeType,
  MemoryProtection,
  MemoryState,
} from '../win/defines.js';
import { MemoryBasicInformation } from '../win/structs.js';
import type { CMachineCode } from '../cmachinecode.js';
import { Pattern } from '../win/scanner.js';
import {
  AllocNearRangeError,
  computeNearAllocRange,
  freeRegionCandidate,
  nearProbeAddresses,
} from '../near-alloc.js';

/**
 * Base abstract class that implements helper asynchronous scalar reads/writes
 * by translating them into core `read` and `write` calls.
 * Custom/Remote accessors can inherit from this to get all helper methods for free.
 */
export abstract class AbstractMemoryAccessor implements IMemoryAccessor {
  protected _processId: number;
  constructor(processId: number) {
    this._processId = processId;
  }

  enableDebug(): void {}

  disableDebug(): void {}

  abstract machineCode(machineCode: CMachineCode): Promise<number>;

  get processId(): number {
    return this._processId;
  }

  get isLocal() {
    return this.processId === currentProcessId;
  }

  abstract read(
    address: AddressLike,
    size: number,
    offset?: number,
  ): Promise<Buffer>;
  abstract write(
    address: AddressLike,
    data: Buffer | Uint8Array,
    offset?: number,
  ): Promise<number>;
  abstract alloc(
    size: number,
    address?: AddressLike | null,
    protection?: MemoryProtection,
    allocationType?: MemoryState,
  ): Promise<AddressLike>;
  abstract free(
    address: AddressLike,
    size?: number,
    freeType?: MemoryFreeType,
  ): Promise<boolean>;
  abstract protect(
    address: AddressLike,
    size: number,
    newProtect: MemoryProtection,
  ): Promise<MemoryProtection>;
  abstract query(address: AddressLike): Promise<MemoryBasicInformation>;

  async allocNear(
    target: AddressLike,
    size: number,
    options: AllocNearOptions = {},
  ): Promise<AddressLike> {
    const range = computeNearAllocRange(target, options);
    const protection = options.protection ?? MemoryProtection.EXECUTE_READWRITE;
    const allocationType = (MemoryState.COMMIT |
      MemoryState.RESERVE) as MemoryState;

    for (const probeAddr of nearProbeAddresses(range, 'backward')) {
      const info = await this.query(probeAddr);
      const candidate = freeRegionCandidate(info, size, range);
      if (candidate === null) continue;
      try {
        return await this.alloc(size, candidate, protection, allocationType);
      } catch {
        /* region got claimed or rejected between query and alloc -- keep looking */
      }
    }
    for (const probeAddr of nearProbeAddresses(range, 'forward')) {
      const info = await this.query(probeAddr);
      const candidate = freeRegionCandidate(info, size, range);
      if (candidate === null) continue;
      try {
        return await this.alloc(size, candidate, protection, allocationType);
      } catch {
        /* region got claimed or rejected between query and alloc -- keep looking */
      }
    }
    throw new AllocNearRangeError(range.target, range.maxDistance);
  }

  async readInt8(address: AddressLike, offset = 0): Promise<number> {
    const buf = await this.read(resolveAddress(address) + offset, 1);
    return buf.readInt8(0);
  }
  async readUInt8(address: AddressLike, offset = 0): Promise<number> {
    const buf = await this.read(resolveAddress(address) + offset, 1);
    return buf.readUInt8(0);
  }
  async readInt16(address: AddressLike, offset = 0): Promise<number> {
    const buf = await this.read(resolveAddress(address) + offset, 2);
    return buf.readInt16LE(0);
  }
  async readUInt16(address: AddressLike, offset = 0): Promise<number> {
    const buf = await this.read(resolveAddress(address) + offset, 2);
    return buf.readUInt16LE(0);
  }
  async readInt32(address: AddressLike, offset = 0): Promise<number> {
    const buf = await this.read(resolveAddress(address) + offset, 4);
    return buf.readInt32LE(0);
  }
  async readUInt32(address: AddressLike, offset = 0): Promise<number> {
    const buf = await this.read(resolveAddress(address) + offset, 4);
    return buf.readUInt32LE(0);
  }
  async readInt64(address: AddressLike, offset = 0): Promise<bigint> {
    const buf = await this.read(resolveAddress(address) + offset, 8);
    return buf.readBigInt64LE(0);
  }
  async readUInt64(address: AddressLike, offset = 0): Promise<bigint> {
    const buf = await this.read(resolveAddress(address) + offset, 8);
    return buf.readBigUInt64LE(0);
  }
  async readFloat(address: AddressLike, offset = 0): Promise<number> {
    const buf = await this.read(resolveAddress(address) + offset, 4);
    return buf.readFloatLE(0);
  }
  async readDouble(address: AddressLike, offset = 0): Promise<number> {
    const buf = await this.read(resolveAddress(address) + offset, 8);
    return buf.readDoubleLE(0);
  }
  async readPointer(address: AddressLike, offset = 0): Promise<number> {
    const buf = await this.read(resolveAddress(address) + offset, 8);
    return Number(buf.readBigUInt64LE(0));
  }

  async writeInt8(
    address: AddressLike,
    value: number,
    offset = 0,
  ): Promise<number> {
    const buf = Buffer.alloc(1);
    buf.writeInt8(value, 0);
    return await this.write(resolveAddress(address) + offset, buf);
  }
  async writeUInt8(
    address: AddressLike,
    value: number,
    offset = 0,
  ): Promise<number> {
    const buf = Buffer.alloc(1);
    buf.writeUInt8(value, 0);
    return await this.write(resolveAddress(address) + offset, buf);
  }
  async writeInt16(
    address: AddressLike,
    value: number,
    offset = 0,
  ): Promise<number> {
    const buf = Buffer.alloc(2);
    buf.writeInt16LE(value, 0);
    return await this.write(resolveAddress(address) + offset, buf);
  }
  async writeUInt16(
    address: AddressLike,
    value: number,
    offset = 0,
  ): Promise<number> {
    const buf = Buffer.alloc(2);
    buf.writeUInt16LE(value, 0);
    return await this.write(resolveAddress(address) + offset, buf);
  }
  async writeInt32(
    address: AddressLike,
    value: number,
    offset = 0,
  ): Promise<number> {
    const buf = Buffer.alloc(4);
    buf.writeInt32LE(value, 0);
    return await this.write(resolveAddress(address) + offset, buf);
  }
  async writeUInt32(
    address: AddressLike,
    value: number,
    offset = 0,
  ): Promise<number> {
    const buf = Buffer.alloc(4);
    buf.writeUInt32LE(value, 0);
    return await this.write(resolveAddress(address) + offset, buf);
  }
  async writeInt64(
    address: AddressLike,
    value: bigint | number,
    offset = 0,
  ): Promise<number> {
    const buf = Buffer.alloc(8);
    buf.writeBigInt64LE(BigInt(value), 0);
    return await this.write(resolveAddress(address) + offset, buf);
  }
  async writeUInt64(
    address: AddressLike,
    value: bigint | number,
    offset = 0,
  ): Promise<number> {
    const buf = Buffer.alloc(8);
    buf.writeBigUInt64LE(BigInt(value), 0);
    return await this.write(resolveAddress(address) + offset, buf);
  }
  async writeFloat(
    address: AddressLike,
    value: number,
    offset = 0,
  ): Promise<number> {
    const buf = Buffer.alloc(4);
    buf.writeFloatLE(value, 0);
    return await this.write(resolveAddress(address) + offset, buf);
  }
  async writeDouble(
    address: AddressLike,
    value: number,
    offset = 0,
  ): Promise<number> {
    const buf = Buffer.alloc(8);
    buf.writeDoubleLE(value, 0);
    return await this.write(resolveAddress(address) + offset, buf);
  }
  async writePointer(
    address: AddressLike,
    value: number | bigint,
    offset = 0,
  ): Promise<number> {
    const buf = Buffer.alloc(8);
    buf.writeBigUInt64LE(BigInt(value), 0);
    return await this.write(resolveAddress(address) + offset, buf);
  }

  abstract scan(
    address: AddressLike,
    size: number,
    pattern: Pattern | string,
  ): AsyncGenerator<NativeMemory>;

  /**
   * Executes an asynchronous callback with this accessor bound as the ambient context.
   * Any Win32 CFunction invoked inside `fn` will automatically route through this accessor.
   */
  public run<T>(fn: () => Promise<T> | T): Promise<T> {
    return runOn(this, fn);
  }
}

/**
 * Base abstract class that implements helper typed scalar reads/writes
 * by translating them into core `readSync` and `writeSync` calls.
 * Custom/Remote accessors can inherit from this to get all helper methods for free.
 */
export abstract class AbstractSyncMemoryAccessor
  extends AbstractMemoryAccessor
  implements ISyncMemoryAccessor
{
  /**
   * Executes a synchronous callback with this accessor bound as the ambient context.
   * Any Win32 CFunction invoked inside `fn` will automatically route through this accessor.
   */
  public runSync<T>(fn: () => T): T {
    return runOnSync(this, fn);
  }
  abstract readSync(
    address: AddressLike,
    size: number,
    offset?: number,
  ): Buffer;
  abstract writeSync(
    address: AddressLike,
    data: Buffer | Uint8Array,
    offset?: number,
  ): number;
  abstract allocSync(
    size: number,
    address?: AddressLike | null,
    protection?: MemoryProtection,
    allocationType?: MemoryState,
  ): AddressLike;
  abstract freeSync(
    address: AddressLike,
    size?: number,
    freeType?: MemoryFreeType,
  ): boolean;
  abstract protectSync(
    address: AddressLike,
    size: number,
    newProtect: MemoryProtection,
  ): MemoryProtection;
  abstract querySync(address: AddressLike): MemoryBasicInformation;

  /** Synchronous twin of {@link AbstractMemoryAccessor.allocNear}. */
  allocNearSync(
    target: AddressLike,
    size: number,
    options: AllocNearOptions = {},
  ): AddressLike {
    const range = computeNearAllocRange(target, options);
    const protection = options.protection ?? MemoryProtection.EXECUTE_READWRITE;
    const allocationType = (MemoryState.COMMIT |
      MemoryState.RESERVE) as MemoryState;

    for (const probeAddr of nearProbeAddresses(range, 'backward')) {
      const info = this.querySync(probeAddr);
      const candidate = freeRegionCandidate(info, size, range);
      if (candidate === null) continue;
      try {
        return this.allocSync(size, candidate, protection, allocationType);
      } catch {
        /* region got claimed or rejected between query and alloc -- keep looking */
      }
    }
    for (const probeAddr of nearProbeAddresses(range, 'forward')) {
      const info = this.querySync(probeAddr);
      const candidate = freeRegionCandidate(info, size, range);
      if (candidate === null) continue;
      try {
        return this.allocSync(size, candidate, protection, allocationType);
      } catch {
        /* region got claimed or rejected between query and alloc -- keep looking */
      }
    }
    throw new AllocNearRangeError(range.target, range.maxDistance);
  }

  abstract machineCodeSync(machineCode: CMachineCode): number;

  override async machineCode(machineCode: CMachineCode): Promise<number> {
    return this.machineCodeSync(machineCode);
  }

  readInt8Sync(address: AddressLike, offset = 0): number {
    return this.readSync(resolveAddress(address) + offset, 1).readInt8(0);
  }
  readUInt8Sync(address: AddressLike, offset = 0): number {
    return this.readSync(resolveAddress(address) + offset, 1).readUInt8(0);
  }
  readInt16Sync(address: AddressLike, offset = 0): number {
    return this.readSync(resolveAddress(address) + offset, 2).readInt16LE(0);
  }
  readUInt16Sync(address: AddressLike, offset = 0): number {
    return this.readSync(resolveAddress(address) + offset, 2).readUInt16LE(0);
  }
  readInt32Sync(address: AddressLike, offset = 0): number {
    return this.readSync(resolveAddress(address) + offset, 4).readInt32LE(0);
  }
  readUInt32Sync(address: AddressLike, offset = 0): number {
    return this.readSync(resolveAddress(address) + offset, 4).readUInt32LE(0);
  }
  readInt64Sync(address: AddressLike, offset = 0): bigint {
    return this.readSync(resolveAddress(address) + offset, 8).readBigInt64LE(0);
  }
  readUInt64Sync(address: AddressLike, offset = 0): bigint {
    return this.readSync(resolveAddress(address) + offset, 8).readBigUInt64LE(
      0,
    );
  }
  readFloatSync(address: AddressLike, offset = 0): number {
    return this.readSync(resolveAddress(address) + offset, 4).readFloatLE(0);
  }
  readDoubleSync(address: AddressLike, offset = 0): number {
    return this.readSync(resolveAddress(address) + offset, 8).readDoubleLE(0);
  }
  readPointerSync(address: AddressLike, offset = 0): number {
    return Number(
      this.readSync(resolveAddress(address) + offset, 8).readBigUInt64LE(0),
    );
  }

  writeInt8Sync(address: AddressLike, value: number, offset = 0): number {
    const buf = Buffer.alloc(1);
    buf.writeInt8(value, 0);
    return this.writeSync(resolveAddress(address) + offset, buf);
  }
  writeUInt8Sync(address: AddressLike, value: number, offset = 0): number {
    const buf = Buffer.alloc(1);
    buf.writeUInt8(value, 0);
    return this.writeSync(resolveAddress(address) + offset, buf);
  }
  writeInt16Sync(address: AddressLike, value: number, offset = 0): number {
    const buf = Buffer.alloc(2);
    buf.writeInt16LE(value, 0);
    return this.writeSync(resolveAddress(address) + offset, buf);
  }
  writeUInt16Sync(address: AddressLike, value: number, offset = 0): number {
    const buf = Buffer.alloc(2);
    buf.writeUInt16LE(value, 0);
    return this.writeSync(resolveAddress(address) + offset, buf);
  }
  writeInt32Sync(address: AddressLike, value: number, offset = 0): number {
    const buf = Buffer.alloc(4);
    buf.writeInt32LE(value, 0);
    return this.writeSync(resolveAddress(address) + offset, buf);
  }
  writeUInt32Sync(address: AddressLike, value: number, offset = 0): number {
    const buf = Buffer.alloc(4);
    buf.writeUInt32LE(value, 0);
    return this.writeSync(resolveAddress(address) + offset, buf);
  }
  writeInt64Sync(
    address: AddressLike,
    value: bigint | number,
    offset = 0,
  ): number {
    const buf = Buffer.alloc(8);
    buf.writeBigInt64LE(BigInt(value), 0);
    return this.writeSync(resolveAddress(address) + offset, buf);
  }
  writeUInt64Sync(
    address: AddressLike,
    value: bigint | number,
    offset = 0,
  ): number {
    const buf = Buffer.alloc(8);
    buf.writeBigUInt64LE(BigInt(value), 0);
    return this.writeSync(resolveAddress(address) + offset, buf);
  }
  writeFloatSync(address: AddressLike, value: number, offset = 0): number {
    const buf = Buffer.alloc(4);
    buf.writeFloatLE(value, 0);
    return this.writeSync(resolveAddress(address) + offset, buf);
  }
  writeDoubleSync(address: AddressLike, value: number, offset = 0): number {
    const buf = Buffer.alloc(8);
    buf.writeDoubleLE(value, 0);
    return this.writeSync(resolveAddress(address) + offset, buf);
  }
  writePointerSync(
    address: AddressLike,
    value: number | bigint,
    offset = 0,
  ): number {
    const buf = Buffer.alloc(8);
    buf.writeBigUInt64LE(BigInt(value), 0);
    return this.writeSync(resolveAddress(address) + offset, buf);
  }

  // --- Generic Asynchronous Implementations wrapping Synchronous versions ---
  async read(
    address: AddressLike,
    size: number,
    offset?: number,
  ): Promise<Buffer> {
    return this.readSync(address, size, offset);
  }
  async write(
    address: AddressLike,
    data: Buffer | Uint8Array,
    offset?: number,
  ): Promise<number> {
    return this.writeSync(address, data, offset);
  }
  async alloc(
    size: number,
    address?: AddressLike | null,
    protection?: MemoryProtection,
    allocationType: MemoryState = (MemoryState.COMMIT |
      MemoryState.RESERVE) as MemoryState,
  ): Promise<AddressLike> {
    return this.allocSync(size, address, protection, allocationType);
  }
  async free(
    address: AddressLike,
    size?: number,
    freeType?: MemoryFreeType,
  ): Promise<boolean> {
    return this.freeSync(address, size, freeType);
  }
  async protect(
    address: AddressLike,
    size: number,
    newProtect: MemoryProtection,
  ): Promise<MemoryProtection> {
    return this.protectSync(address, size, newProtect);
  }
  async query(address: AddressLike): Promise<MemoryBasicInformation> {
    return this.querySync(address);
  }

  // Async scalar reads mapped to their sync counterparts
  override async readInt8(address: AddressLike, offset = 0): Promise<number> {
    return this.readInt8Sync(address, offset);
  }
  override async readUInt8(address: AddressLike, offset = 0): Promise<number> {
    return this.readUInt8Sync(address, offset);
  }
  override async readInt16(address: AddressLike, offset = 0): Promise<number> {
    return this.readInt16Sync(address, offset);
  }
  override async readUInt16(address: AddressLike, offset = 0): Promise<number> {
    return this.readUInt16Sync(address, offset);
  }
  override async readInt32(address: AddressLike, offset = 0): Promise<number> {
    return this.readInt32Sync(address, offset);
  }
  override async readUInt32(address: AddressLike, offset = 0): Promise<number> {
    return this.readUInt32Sync(address, offset);
  }
  override async readInt64(address: AddressLike, offset = 0): Promise<bigint> {
    return this.readInt64Sync(address, offset);
  }
  override async readUInt64(address: AddressLike, offset = 0): Promise<bigint> {
    return this.readUInt64Sync(address, offset);
  }
  override async readFloat(address: AddressLike, offset = 0): Promise<number> {
    return this.readFloatSync(address, offset);
  }
  override async readDouble(address: AddressLike, offset = 0): Promise<number> {
    return this.readDoubleSync(address, offset);
  }
  override async readPointer(
    address: AddressLike,
    offset = 0,
  ): Promise<number> {
    return this.readPointerSync(address, offset);
  }

  // Async scalar writes mapped to their sync counterparts
  override async writeInt8(
    address: AddressLike,
    value: number,
    offset = 0,
  ): Promise<number> {
    return this.writeInt8Sync(address, value, offset);
  }
  override async writeUInt8(
    address: AddressLike,
    value: number,
    offset = 0,
  ): Promise<number> {
    return this.writeUInt8Sync(address, value, offset);
  }
  override async writeInt16(
    address: AddressLike,
    value: number,
    offset = 0,
  ): Promise<number> {
    return this.writeInt16Sync(address, value, offset);
  }
  override async writeUInt16(
    address: AddressLike,
    value: number,
    offset = 0,
  ): Promise<number> {
    return this.writeUInt16Sync(address, value, offset);
  }
  override async writeInt32(
    address: AddressLike,
    value: number,
    offset = 0,
  ): Promise<number> {
    return this.writeInt32Sync(address, value, offset);
  }
  override async writeUInt32(
    address: AddressLike,
    value: number,
    offset = 0,
  ): Promise<number> {
    return this.writeUInt32Sync(address, value, offset);
  }
  override async writeInt64(
    address: AddressLike,
    value: bigint | number,
    offset = 0,
  ): Promise<number> {
    return this.writeInt64Sync(address, value, offset);
  }
  override async writeUInt64(
    address: AddressLike,
    value: bigint | number,
    offset = 0,
  ): Promise<number> {
    return this.writeUInt64Sync(address, value, offset);
  }
  override async writeFloat(
    address: AddressLike,
    value: number,
    offset = 0,
  ): Promise<number> {
    return this.writeFloatSync(address, value, offset);
  }
  override async writeDouble(
    address: AddressLike,
    value: number,
    offset = 0,
  ): Promise<number> {
    return this.writeDoubleSync(address, value, offset);
  }
  override async writePointer(
    address: AddressLike,
    value: number | bigint,
    offset = 0,
  ): Promise<number> {
    return this.writePointerSync(address, value, offset);
  }

  abstract scanSync(
    address: AddressLike,
    size: number,
    pattern: Pattern | string,
  ): Generator<NativeMemory>;

  override async *scan(
    address: AddressLike,
    size: number,
    pattern: Pattern | string,
  ): AsyncGenerator<NativeMemory> {
    yield* this.scanSync(address, size, pattern);
  }
}
