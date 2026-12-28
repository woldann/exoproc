import type {
  MemoryFreeType,
  MemoryProtection,
  MemoryState,
} from './win/defines.js';
import type { CFunction } from './cfunction.js';
import type { AddressLike, NativeMemory } from './pointer.js';
import type { MemoryBasicInformation } from './win/structs.js';
import type { CCallResult } from './types.js';
import type { Pattern } from './win/scanner.js';
import type { CMachineCode } from './cmachinecode.js';
import type { IStructArena } from './struct/arena.js';

export interface AllocNearOptions {
  /** Max distance (bytes) from `target` to search in either direction. Default: ~2GB (5-byte JMP reach). */
  maxDistance?: bigint;
  protection?: MemoryProtection;
}

/**
 * Unified asynchronous memory accessor interface.
 *
 * Every accessor in Exoproc (local, remote, NThread, PipeCallLoop, NShm,
 * WorkerLocalAccessor, and all middleware) implements this single contract.
 * Synchronous field-level memory access lives on `Struct` / `IStructArena`.
 */
export interface IMemoryAccessor {
  readonly isLocal: boolean;
  readonly processId: number;
  enableDebug(): void;
  disableDebug(): void;
  read(address: AddressLike, size: number, offset?: number): Promise<Buffer>;
  write(
    address: AddressLike,
    data: Buffer | Uint8Array,
    offset?: number,
  ): Promise<number>;
  alloc(
    size: number,
    address?: AddressLike | null,
    protection?: MemoryProtection,
    allocationType?: MemoryState,
  ): Promise<AddressLike>;
  allocNear(
    target: AddressLike,
    size: number,
    options?: AllocNearOptions,
  ): Promise<AddressLike>;
  free(
    address: AddressLike,
    size?: number,
    freeType?: MemoryFreeType,
  ): Promise<boolean>;
  protect(
    address: AddressLike,
    size: number,
    newProtect: MemoryProtection,
  ): Promise<MemoryProtection>;
  query(address: AddressLike): Promise<MemoryBasicInformation>;
  readInt8(address: AddressLike, offset?: number): Promise<number>;
  readUInt8(address: AddressLike, offset?: number): Promise<number>;
  readInt16(address: AddressLike, offset?: number): Promise<number>;
  readUInt16(address: AddressLike, offset?: number): Promise<number>;
  readInt32(address: AddressLike, offset?: number): Promise<number>;
  readUInt32(address: AddressLike, offset?: number): Promise<number>;
  readInt64(address: AddressLike, offset?: number): Promise<bigint>;
  readUInt64(address: AddressLike, offset?: number): Promise<bigint>;
  readFloat(address: AddressLike, offset?: number): Promise<number>;
  readDouble(address: AddressLike, offset?: number): Promise<number>;
  readPointer(address: AddressLike, offset?: number): Promise<number>;
  writeInt8(
    address: AddressLike,
    value: number,
    offset?: number,
  ): Promise<number>;
  writeUInt8(
    address: AddressLike,
    value: number,
    offset?: number,
  ): Promise<number>;
  writeInt16(
    address: AddressLike,
    value: number,
    offset?: number,
  ): Promise<number>;
  writeUInt16(
    address: AddressLike,
    value: number,
    offset?: number,
  ): Promise<number>;
  writeInt32(
    address: AddressLike,
    value: number,
    offset?: number,
  ): Promise<number>;
  writeUInt32(
    address: AddressLike,
    value: number,
    offset?: number,
  ): Promise<number>;
  writeInt64(
    address: AddressLike,
    value: bigint | number,
    offset?: number,
  ): Promise<number>;
  writeUInt64(
    address: AddressLike,
    value: bigint | number,
    offset?: number,
  ): Promise<number>;
  writeFloat(
    address: AddressLike,
    value: number,
    offset?: number,
  ): Promise<number>;
  writeDouble(
    address: AddressLike,
    value: number,
    offset?: number,
  ): Promise<number>;
  writePointer(
    address: AddressLike,
    value: number | bigint,
    offset?: number,
  ): Promise<number>;
  scan(
    address: AddressLike,
    size: number,
    pattern: Pattern | string,
  ): AsyncGenerator<NativeMemory>;
  machineCode(machineCode: CMachineCode): Promise<number>;
  getStructArena?(): IStructArena | undefined;
  ensureStructArena?(): Promise<IStructArena | undefined>;
  run?<T>(fn: () => Promise<T> | T): Promise<T>;
}

/**
 * Memory accessor capable of invoking native functions in its target context.
 */
export interface ICallableMemoryAccessor extends IMemoryAccessor {
  call(func: CFunction, ...args: any[]): Promise<CCallResult>;
}
