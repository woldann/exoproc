import { type AddressLike, NativeMemory } from '../pointer.js';
import { currentProcessId, resolveAddress } from '../ffi.js';
import { createBoundScope, runOn } from '../runner-context.js';
import type { RunnerScope, RunOnOptions } from '../win/symbols.js';
import type { AllocNearOptions, IMemoryAccessor } from '../iaccessor.js';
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
 * Base abstract class implementing typed scalar read/write helpers, `allocNear`,
 * and `run()` on top of the core `IMemoryAccessor` primitives.
 */
export abstract class AbstractMemoryAccessor implements IMemoryAccessor {
  protected _processId: number;

  constructor(processId: number) {
    this._processId = processId;
  }

  enableDebug(): void {}

  disableDebug(): void {}

  get processId(): number {
    return this._processId;
  }

  get isLocal(): boolean {
    return this.processId === currentProcessId;
  }

  abstract machineCode(machineCode: CMachineCode): Promise<number>;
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
  abstract scan(
    address: AddressLike,
    size: number,
    pattern: Pattern | string,
  ): AsyncGenerator<NativeMemory>;

  async allocNear(
    target: AddressLike,
    size: number,
    options: AllocNearOptions = {},
  ): Promise<AddressLike> {
    const range = computeNearAllocRange(target, options);
    const protection = options.protection ?? MemoryProtection.EXECUTE_READWRITE;
    const allocationType = (MemoryState.COMMIT |
      MemoryState.RESERVE) as MemoryState;

    for (const direction of ['backward', 'forward'] as const) {
      for (const probeAddr of nearProbeAddresses(range, direction)) {
        const info = await this.query(probeAddr);
        const candidate = freeRegionCandidate(info, size, range);
        if (candidate === null) continue;
        try {
          return await this.alloc(size, candidate, protection, allocationType);
        } catch {
          // Region got claimed or rejected between query and alloc -- keep looking.
        }
      }
    }
    throw new AllocNearRangeError(range.target, range.maxDistance);
  }

  private async readScalar<T>(
    address: AddressLike,
    offset: number,
    size: number,
    decode: (buf: Buffer) => T,
  ): Promise<T> {
    return decode(await this.read(resolveAddress(address) + offset, size));
  }

  private async writeScalar(
    address: AddressLike,
    offset: number,
    size: number,
    encode: (buf: Buffer) => void,
  ): Promise<number> {
    const buf = Buffer.alloc(size);
    encode(buf);
    return this.write(resolveAddress(address) + offset, buf);
  }

  readInt8(address: AddressLike, offset = 0): Promise<number> {
    return this.readScalar(address, offset, 1, (b) => b.readInt8(0));
  }
  readUInt8(address: AddressLike, offset = 0): Promise<number> {
    return this.readScalar(address, offset, 1, (b) => b.readUInt8(0));
  }
  readInt16(address: AddressLike, offset = 0): Promise<number> {
    return this.readScalar(address, offset, 2, (b) => b.readInt16LE(0));
  }
  readUInt16(address: AddressLike, offset = 0): Promise<number> {
    return this.readScalar(address, offset, 2, (b) => b.readUInt16LE(0));
  }
  readInt32(address: AddressLike, offset = 0): Promise<number> {
    return this.readScalar(address, offset, 4, (b) => b.readInt32LE(0));
  }
  readUInt32(address: AddressLike, offset = 0): Promise<number> {
    return this.readScalar(address, offset, 4, (b) => b.readUInt32LE(0));
  }
  readInt64(address: AddressLike, offset = 0): Promise<bigint> {
    return this.readScalar(address, offset, 8, (b) => b.readBigInt64LE(0));
  }
  readUInt64(address: AddressLike, offset = 0): Promise<bigint> {
    return this.readScalar(address, offset, 8, (b) => b.readBigUInt64LE(0));
  }
  readFloat(address: AddressLike, offset = 0): Promise<number> {
    return this.readScalar(address, offset, 4, (b) => b.readFloatLE(0));
  }
  readDouble(address: AddressLike, offset = 0): Promise<number> {
    return this.readScalar(address, offset, 8, (b) => b.readDoubleLE(0));
  }
  readPointer(address: AddressLike, offset = 0): Promise<number> {
    return this.readScalar(address, offset, 8, (b) =>
      Number(b.readBigUInt64LE(0)),
    );
  }

  writeInt8(address: AddressLike, value: number, offset = 0): Promise<number> {
    return this.writeScalar(address, offset, 1, (b) => b.writeInt8(value, 0));
  }
  writeUInt8(address: AddressLike, value: number, offset = 0): Promise<number> {
    return this.writeScalar(address, offset, 1, (b) => b.writeUInt8(value, 0));
  }
  writeInt16(address: AddressLike, value: number, offset = 0): Promise<number> {
    return this.writeScalar(address, offset, 2, (b) =>
      b.writeInt16LE(value, 0),
    );
  }
  writeUInt16(
    address: AddressLike,
    value: number,
    offset = 0,
  ): Promise<number> {
    return this.writeScalar(address, offset, 2, (b) =>
      b.writeUInt16LE(value, 0),
    );
  }
  writeInt32(address: AddressLike, value: number, offset = 0): Promise<number> {
    return this.writeScalar(address, offset, 4, (b) =>
      b.writeInt32LE(value, 0),
    );
  }
  writeUInt32(
    address: AddressLike,
    value: number,
    offset = 0,
  ): Promise<number> {
    return this.writeScalar(address, offset, 4, (b) =>
      b.writeUInt32LE(value, 0),
    );
  }
  writeInt64(
    address: AddressLike,
    value: bigint | number,
    offset = 0,
  ): Promise<number> {
    return this.writeScalar(address, offset, 8, (b) =>
      b.writeBigInt64LE(BigInt(value), 0),
    );
  }
  writeUInt64(
    address: AddressLike,
    value: bigint | number,
    offset = 0,
  ): Promise<number> {
    return this.writeScalar(address, offset, 8, (b) =>
      b.writeBigUInt64LE(BigInt(value), 0),
    );
  }
  writeFloat(address: AddressLike, value: number, offset = 0): Promise<number> {
    return this.writeScalar(address, offset, 4, (b) =>
      b.writeFloatLE(value, 0),
    );
  }
  writeDouble(
    address: AddressLike,
    value: number,
    offset = 0,
  ): Promise<number> {
    return this.writeScalar(address, offset, 8, (b) =>
      b.writeDoubleLE(value, 0),
    );
  }
  writePointer(
    address: AddressLike,
    value: number | bigint,
    offset = 0,
  ): Promise<number> {
    return this.writeScalar(address, offset, 8, (b) =>
      b.writeBigUInt64LE(BigInt(value), 0),
    );
  }

  /**
   * Returns a Win32 execution scope explicitly bound to this accessor
   * (e.g. `const w = await memory.scope(); await w.VirtualAlloc(...); new w.RECT();`).
   */
  public scope(options: RunOnOptions = {}): Promise<RunnerScope> {
    return createBoundScope(this, options);
  }

  /**
   * Runs an async callback with a Win32 execution scope explicitly bound to this accessor.
   */
  public run<T>(
    fn: (scope: RunnerScope) => Promise<T> | T,
    options: RunOnOptions = {},
  ): Promise<T> {
    return runOn(this, fn, options);
  }
}
