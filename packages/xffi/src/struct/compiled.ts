import { ptr as bunPtr, type Pointer, toArrayBuffer } from 'bun:ffi';
import {
  type AddressLike,
  SyncNativeMemory,
  SyncNativePointer,
} from '../pointer.js';
import type { StructSchema } from '../types.js';
import { compileStruct, resolveAddress } from '../ffi.js';
import { getActiveArena } from '../runner-context.js';
import {
  type IStructArena,
  isStructAllocation,
  isStructArena,
  localStructArena,
  type StructAllocation,
} from './arena.js';
import { readField, writeField } from './field-io.js';
import type {
  IStruct,
  PlainStructType,
  StructConstructor,
  StructType,
} from './types.js';

let classCache: WeakMap<StructSchema, any> | undefined;

function isTypedArray(val: unknown): val is ArrayBufferView {
  return ArrayBuffer.isView(val) && !(val instanceof DataView);
}

function isAddressValue(val: unknown): val is AddressLike {
  return (
    typeof val === 'number' ||
    typeof val === 'bigint' ||
    (typeof val === 'object' && val !== null && 'address' in val)
  );
}

interface ResolvedBacking {
  address: number;
  view: DataView;
  buffer?: Buffer;
  arena?: IStructArena;
  isRevoked?: () => boolean;
  initialValues?: Record<string, any>;
}

function resolveBacking(
  length: number,
  sourceOrValues?: unknown,
  explicitValues?: unknown,
): ResolvedBacking {
  const safeLen = Math.max(length, 1);

  // 1. Internal/explicit StructAllocation (e.g. from an arena or nested struct view)
  if (isStructAllocation(sourceOrValues)) {
    return {
      address: sourceOrValues.address,
      view: sourceOrValues.view,
      buffer: sourceOrValues.buffer,
      arena: sourceOrValues.arena,
      isRevoked: sourceOrValues.isRevoked,
      initialValues: explicitValues as Record<string, any> | undefined,
    };
  }

  // 2. Explicit arena (`new RECT(myArena)` or `new RECT(myArena, { left: 1 })`)
  if (isStructArena(sourceOrValues)) {
    const alloc: StructAllocation = sourceOrValues.alloc(safeLen);
    return {
      address: alloc.address,
      view: alloc.view,
      buffer: alloc.buffer,
      arena: alloc.arena ?? sourceOrValues,
      isRevoked: alloc.isRevoked,
      initialValues: explicitValues as Record<string, any> | undefined,
    };
  }

  // 3. Existing host Buffer / TypedArray / DataView (zero-copy view)
  if (ArrayBuffer.isView(sourceOrValues)) {
    const byteOffset = sourceOrValues.byteOffset;
    const byteLength = Math.min(sourceOrValues.byteLength, safeLen);
    const view = new DataView(sourceOrValues.buffer, byteOffset, byteLength);
    const buffer = Buffer.from(sourceOrValues.buffer, byteOffset, byteLength);
    return {
      address: Number(bunPtr(sourceOrValues as any)),
      view,
      buffer,
      initialValues: explicitValues as Record<string, any> | undefined,
    };
  }

  // 4. Raw host-local virtual address (`new Point(ptrAddr)`)
  if (isAddressValue(sourceOrValues)) {
    const addr = resolveAddress(sourceOrValues);
    if (addr === 0) {
      return {
        address: 0,
        view: new DataView(new ArrayBuffer(0)),
      };
    }
    const ab = toArrayBuffer(addr as Pointer, 0, safeLen);
    return {
      address: addr,
      view: new DataView(ab),
      buffer: Buffer.from(ab),
      initialValues: explicitValues as Record<string, any> | undefined,
    };
  }

  // 5. Default / initialValues object -> allocate from ambient arena (or localStructArena)
  const arena = getActiveArena() ?? localStructArena;
  const alloc = arena.alloc(safeLen);
  return {
    address: alloc.address,
    view: alloc.view,
    buffer: alloc.buffer,
    arena: alloc.arena ?? arena,
    isRevoked: alloc.isRevoked,
    initialValues:
      sourceOrValues && typeof sourceOrValues === 'object'
        ? (sourceOrValues as Record<string, any>)
        : undefined,
  };
}

function serializeValue(val: any): any {
  if (val && typeof val === 'object') {
    if (typeof val.toJSON === 'function') return val.toJSON();
    if (isTypedArray(val)) return Array.from(val as any);
  }
  return val;
}

function formatFieldValue(val: any): string {
  if (isTypedArray(val)) {
    return `[${val.toString()}]`;
  }
  return String(val);
}

/**
 * Returns (and caches) the single synchronous compiled class for `schema`.
 *
 * Every struct instance wraps a host-accessible `DataView` (either a local
 * `Buffer` or a mapped `NShmArena` slab slice) and exposes `address` as the
 * native virtual address seen by the target (or local) process.
 */
export function getCompiledClass(schema: StructSchema) {
  if (!classCache) {
    classCache = new WeakMap<StructSchema, any>();
  }
  let CompiledClass = classCache.get(schema);
  if (CompiledClass) return CompiledClass;

  const computed = compileStruct(schema);
  const length = computed.totalSize;

  CompiledClass = class extends SyncNativeMemory implements IStruct {
    public readonly _view: DataView;
    public readonly _backingBuffer?: Buffer;
    public readonly _arena?: IStructArena;
    private readonly _isRevoked?: () => boolean;
    private _freed = false;

    static readonly size = length;
    static readonly schema = schema;
    static readonly computed = computed;
    static readonly isStructClass = true as const;

    static offsetOf(fieldName: string): number {
      const field = computed.fields[fieldName];
      if (!field) {
        throw new Error(
          `Field '${fieldName}' does not exist in struct schema.`,
        );
      }
      return field.offset;
    }

    static alloc(arenaOrValues?: unknown, values?: unknown) {
      if (isStructArena(arenaOrValues)) {
        return new CompiledClass(arenaOrValues, values);
      }
      return new CompiledClass(arenaOrValues);
    }

    static allocArray(
      countOrArena: number | IStructArena,
      countOrValues?: number | Array<Record<string, any> | undefined>,
      maybeValues?: Array<Record<string, any> | undefined>,
    ) {
      const explicitArena = isStructArena(countOrArena)
        ? countOrArena
        : undefined;
      const arena = explicitArena ?? getActiveArena() ?? localStructArena;
      const count = explicitArena
        ? (countOrValues as number)
        : (countOrArena as number);
      const initialValues = explicitArena
        ? maybeValues
        : (countOrValues as Array<Record<string, any> | undefined> | undefined);

      const block = arena.alloc(length * count);
      const instances: any[] = [];
      for (let i = 0; i < count; i++) {
        const byteOffset = i * length;
        const view = new DataView(
          block.view.buffer,
          block.view.byteOffset + byteOffset,
          length,
        );
        const childAlloc: StructAllocation = {
          address: block.address + byteOffset,
          view,
          buffer: block.buffer
            ? block.buffer.subarray(byteOffset, byteOffset + length)
            : undefined,
          arena: block.arena ?? arena,
          isRevoked: block.isRevoked,
        };
        const instance = new CompiledClass(childAlloc);
        if (initialValues && initialValues[i]) {
          instance.assign(initialValues[i]);
        }
        instances.push(instance);
      }
      return instances;
    }

    constructor(sourceOrValues?: unknown, explicitValues?: unknown) {
      const backing = resolveBacking(length, sourceOrValues, explicitValues);
      super(backing.address, length);
      this._view = backing.view;
      this._backingBuffer = backing.buffer;
      this._arena = backing.arena;
      this._isRevoked = backing.isRevoked;

      if (backing.initialValues) {
        this.assign(backing.initialValues);
      }
    }

    private assertAlive(): void {
      if (this._freed || this._isRevoked?.()) {
        throw new Error(
          `Struct memory at ${SyncNativePointer.prototype.toString.call(this)} has been freed or revoked.`,
        );
      }
      if (this._view.byteLength < length && Number(this.address) === 0) {
        throw new Error('Cannot access fields of a NULL struct pointer.');
      }
    }

    get(fieldName: string): any {
      this.assertAlive();
      const field = computed.fields[fieldName];
      if (!field) {
        throw new Error(
          `Field '${fieldName}' does not exist in struct schema.`,
        );
      }
      return readField(this, field);
    }

    set(fieldName: string, value: any): void {
      this.assertAlive();
      const field = computed.fields[fieldName];
      if (!field) {
        throw new Error(
          `Field '${fieldName}' does not exist in struct schema.`,
        );
      }
      writeField(this, field, value);
    }

    assign(values: any): this {
      if (!values) return this;
      this.assertAlive();
      for (const [k, v] of Object.entries(values)) {
        if (v !== undefined) {
          this.set(k, v);
        }
      }
      return this;
    }

    copyFrom(data: Uint8Array, offset = 0): void {
      this.assertAlive();
      const dst = new Uint8Array(
        this._view.buffer,
        this._view.byteOffset + offset,
        this._view.byteLength - offset,
      );
      dst.set(
        data.byteLength > dst.byteLength
          ? data.subarray(0, dst.byteLength)
          : data,
      );
    }

    toBuffer(): Buffer {
      this.assertAlive();
      return Buffer.from(
        this._view.buffer,
        this._view.byteOffset,
        this._view.byteLength,
      );
    }

    override readSync(size: number, offset = 0): Buffer {
      this.assertAlive();
      return Buffer.from(
        this._view.buffer,
        this._view.byteOffset + offset,
        size,
      );
    }

    override writeSync(data: Buffer | Uint8Array, offset = 0): number {
      this.copyFrom(data, offset);
      return data.byteLength;
    }

    override freeSync(): boolean {
      if (this._freed) return false;
      this._freed = true;
      if (this._arena) {
        this._arena.free(this.address);
      }
      return true;
    }

    override async free(accessor?: any): Promise<boolean> {
      if (this._arena) {
        return this.freeSync();
      }
      return super.free(accessor);
    }

    dispose(): void {
      this.freeSync();
    }

    [Symbol.dispose](): void {
      this.dispose();
    }

    toJSON(): Record<string, any> {
      if (this._freed || this._isRevoked?.() || Number(this.address) === 0) {
        return {};
      }
      const out: Record<string, any> = {};
      for (const key of Object.keys(schema)) {
        if (key === '_isUnion') continue;
        out[key] = serializeValue(this.get(key));
      }
      return out;
    }

    override toString(): string {
      const hexAddr = SyncNativePointer.prototype.toString.call(this);
      if (this._freed || this._isRevoked?.()) {
        return `Struct { <freed> } at ${hexAddr} (${length} bytes)`;
      }
      if (Number(this.address) === 0) {
        return `Struct { <null> } at ${hexAddr} (${length} bytes)`;
      }
      const fieldsStr = Object.keys(schema)
        .filter((k) => k !== '_isUnion')
        .map((key) => `${key}: ${formatFieldValue(this.get(key))}`)
        .join(', ');
      return `Struct { ${fieldsStr} } at ${hexAddr} (${length} bytes)`;
    }
  };

  for (const key of Object.keys(computed.fields)) {
    Object.defineProperty(CompiledClass.prototype, key, {
      get() {
        return this.get(key);
      },
      set(value) {
        this.set(key, value);
      },
      enumerable: true,
      configurable: true,
    });
  }

  classCache.set(schema, CompiledClass);
  return CompiledClass;
}

/**
 * Dynamic one-off struct factory (`new Struct(schema, ...)` or `Struct.alloc(schema, ...)`).
 */
export const Struct: StructConstructor = function <S extends StructSchema>(
  schema: S,
  sourceOrValues?: unknown,
  values?: Partial<PlainStructType<S>>,
): StructType<S> {
  const CompiledClass = getCompiledClass(schema);
  return new CompiledClass(sourceOrValues, values);
} as any;

Struct.alloc = function <S extends StructSchema>(
  schema: S,
  arenaOrValues?: IStructArena | Partial<PlainStructType<S>>,
  values?: Partial<PlainStructType<S>>,
): StructType<S> {
  const CompiledClass = getCompiledClass(schema);
  return CompiledClass.alloc(arenaOrValues, values);
};
