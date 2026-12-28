import { type Pointer, ptr } from 'bun:ffi';
import { type CTypeToArgsType, CType } from './types.js';
import { resolveAddress } from './ffi.js';

let defaultAccessor: any = null;

export function setDefaultAccessor(accessor: any): void {
  defaultAccessor = accessor;
}

export const localMemoryAccessor = new Proxy(
  {},
  {
    get(_target, prop) {
      if (!defaultAccessor) {
        throw new Error('localMemoryAccessor used before registration.');
      }
      return defaultAccessor[prop];
    },
    has(_target, prop) {
      if (!defaultAccessor) {
        return false;
      }
      return prop in defaultAccessor;
    },
    getPrototypeOf(_target) {
      if (!defaultAccessor) {
        return null;
      }
      return Object.getPrototypeOf(defaultAccessor);
    },
  },
) as any;

export type AddressLike =
  number | bigint | IPointer | CTypeToArgsType[CType.pointer];

function pointerToSignedNumber(address: Pointer): number {
  const raw = BigInt(address);
  const signed = BigInt.asIntN(64, raw);
  if (signed === 0n && raw !== 0n && Number(address) !== 0) {
    return -1;
  }
  return Number(signed);
}

function pointerToUnsignedHex(address: Pointer): string {
  const raw = BigInt(address);
  const unsigned = BigInt.asUintN(64, raw);
  if (unsigned === 0n && raw !== 0n && Number(address) !== 0) {
    return 'FFFFFFFFFFFFFFFF';
  }
  return unsigned.toString(16).toUpperCase();
}

/**
 * Pure value-object interface representing a native 64-bit memory address.
 * Memory I/O lives on `IMemoryAccessor` (or `Struct` for `DataView`-backed memory),
 * never on pointer objects.
 */
export interface IPointer {
  readonly address: Pointer;
  toNumber(): number;
  toBigInt(): bigint;
  toString(): string;
  isNull(): boolean;
  valueOf(): number;
  add(offset: number): NativePointer;
  sub(offset: number): NativePointer;
  [Symbol.toPrimitive](hint: string): number | string;
}

/**
 * Value-object interface representing a sized native memory range (`address` + `size`).
 */
export interface IMemory extends IPointer {
  readonly size: number;
}

/**
 * Lightweight 64-bit native address wrapper with safe pseudo-handle formatting
 * and address arithmetic (`add`/`sub`).
 */
export class NativePointer implements IPointer {
  public readonly address: Pointer;

  constructor(value: AddressLike | null) {
    if (value === null || value === undefined) {
      this.address = 0 as Pointer;
    } else if (typeof value === 'object' && 'address' in value) {
      this.address = value.address as Pointer;
    } else if (ArrayBuffer.isView(value)) {
      this.address = ptr(value) as Pointer;
    } else {
      this.address = resolveAddress(value) as Pointer;
    }
  }

  toNumber(): number {
    return pointerToSignedNumber(this.address);
  }

  toBigInt(): bigint {
    return BigInt(resolveAddress(this.address));
  }

  toString(): string {
    return `0x${pointerToUnsignedHex(this.address)}`;
  }

  isNull(): boolean {
    return Number(this.address) === 0;
  }

  valueOf(): number {
    return this.toNumber();
  }

  add(offset: number): NativePointer {
    return new NativePointer(this.toNumber() + offset);
  }

  sub(offset: number): NativePointer {
    return new NativePointer(this.toNumber() - offset);
  }

  [Symbol.toPrimitive](hint: string): number | string {
    if (hint === 'string') return this.toString();
    return this.toNumber();
  }
}

/**
 * Lightweight sized native memory range (`address` + `size`).
 */
export class NativeMemory extends NativePointer implements IMemory {
  public readonly size: number;

  constructor(address: AddressLike | null, size: number) {
    super(address);
    this.size = size;
  }

  override toString(): string {
    return `Memory at ${super.toString()} (${this.size} bytes)`;
  }
}
