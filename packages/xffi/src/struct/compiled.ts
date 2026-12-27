import { ptr as bunPtr, toArrayBuffer } from 'bun:ffi';
import {
  type AddressLike,
  localMemoryAccessor,
  NativeMemory,
  NativePointer,
  SyncNativeMemory,
  SyncNativePointer,
} from '../pointer.js';
import type { StructSchema } from '../types.js';
import { compileStruct } from '../ffi.js';
import type { IMemoryAccessor, ISyncMemoryAccessor } from '../iaccessor.js';
import {
  readField,
  readFieldAsync,
  writeField,
  writeFieldAsync,
} from './field-io.js';
import type {
  IStruct,
  ISyncStruct,
  StructConstructor,
  StructType,
  SyncStructConstructor,
  SyncStructType,
} from './types.js';

let classCache: WeakMap<StructSchema, any>;
let asyncClassCache: WeakMap<StructSchema, any>;

// -------------------------------------------------------------

// SyncStruct Compilation
// -------------------------------------------------------------

export function getCompiledClass(schema: StructSchema) {
  if (!classCache) {
    classCache = new WeakMap<StructSchema, any>();
  }
  let CompiledClass = classCache.get(schema);
  if (!CompiledClass) {
    const computed = compileStruct(schema);
    const length = computed.totalSize;

    CompiledClass = class extends SyncNativeMemory implements ISyncStruct {
      public readonly _view: DataView;
      public readonly _accessor: ISyncMemoryAccessor;
      public readonly _backingBuffer?: Buffer;

      static alloc(accessor?: ISyncMemoryAccessor) {
        const resolvedAccessor = accessor ?? localMemoryAccessor;
        const address = resolvedAccessor.allocSync(length);
        return new CompiledClass(address, resolvedAccessor);
      }

      static allocSync(accessor?: ISyncMemoryAccessor) {
        return this.alloc(accessor);
      }

      constructor(
        addressOrAccessor?: AddressLike | ISyncMemoryAccessor | any,
        accessor?: ISyncMemoryAccessor,
      ) {
        let buffer: Buffer | undefined;
        let actualAddress: number | bigint;
        let resolvedAccessor: ISyncMemoryAccessor;
        let initialValues: any = undefined;

        if (
          addressOrAccessor !== undefined &&
          addressOrAccessor !== null &&
          typeof addressOrAccessor === 'object'
        ) {
          if ('address' in addressOrAccessor) {
            resolvedAccessor = accessor ?? localMemoryAccessor;
          } else if (
            'readSync' in addressOrAccessor ||
            'allocSync' in addressOrAccessor
          ) {
            resolvedAccessor = addressOrAccessor as any;
            addressOrAccessor = undefined;
          } else if (ArrayBuffer.isView(addressOrAccessor)) {
            buffer = Buffer.from(
              addressOrAccessor.buffer,
              addressOrAccessor.byteOffset,
              addressOrAccessor.byteLength,
            );
            actualAddress = Number(bunPtr(addressOrAccessor as any));
            resolvedAccessor = accessor ?? localMemoryAccessor;
          } else {
            initialValues = addressOrAccessor;
            addressOrAccessor = undefined;
            resolvedAccessor = accessor ?? localMemoryAccessor;
          }
        } else {
          resolvedAccessor = accessor ?? localMemoryAccessor;
        }

        if (resolvedAccessor && !('readSync' in resolvedAccessor)) {
          throw new Error(
            'Synchronous operations are not supported on this async-only MemoryAccessor. Use Struct instead.',
          );
        }

        if (addressOrAccessor === undefined) {
          if ((resolvedAccessor as any).isDirectLocal) {
            const u8 = new Uint8Array(length);
            buffer = Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength);
            actualAddress = Number(bunPtr(u8));
          } else {
            actualAddress = resolvedAccessor.allocSync(length) as any;
          }
        } else if (
          typeof addressOrAccessor === 'object' &&
          'address' in addressOrAccessor
        ) {
          actualAddress = addressOrAccessor.address as any;
        } else {
          actualAddress = addressOrAccessor as any;
        }

        super(actualAddress as any, length);
        this._accessor = resolvedAccessor;

        if (buffer) {
          this._backingBuffer = buffer;
          this._view = new DataView(
            buffer.buffer,
            buffer.byteOffset,
            buffer.byteLength,
          );
        } else {
          const addrNum = Number(this.address);
          if ((resolvedAccessor as any).isDirectLocal && addrNum > 0) {
            const ab = toArrayBuffer(addrNum as any, 0, length);
            this._view = new DataView(ab);
          } else {
            this._view = new DataView(new ArrayBuffer(0));
          }
        }

        if (initialValues) {
          this.assign(initialValues);
        }
      }

      assign(values: any): this {
        if (!values) return this;
        for (const [k, v] of Object.entries(values)) {
          if (v !== undefined) {
            const field = computed.fields[k];
            if (!field) {
              throw new Error(`Field '${k}' does not exist in struct schema.`);
            }
            (this as any)[k] = v;
          }
        }
        return this;
      }

      get(fieldName: string): any {
        const field = computed.fields[fieldName];
        if (!field) {
          throw new Error(
            `Field '${fieldName}' does not exist in struct schema.`,
          );
        }
        return readField(this, field);
      }

      set(fieldName: string, value: any): any {
        const field = computed.fields[fieldName];
        if (!field) {
          throw new Error(
            `Field '${fieldName}' does not exist in struct schema.`,
          );
        }
        return writeField(this, field, value);
      }

      getAsync(fieldName: string): Promise<any> {
        try {
          return Promise.resolve(this.get(fieldName));
        } catch (err) {
          return Promise.reject(err);
        }
      }

      setAsync(fieldName: string, value: any): Promise<void> {
        try {
          this.set(fieldName, value);
          return Promise.resolve();
        } catch (err) {
          return Promise.reject(err);
        }
      }

      override toString(): string {
        const hexAddr = SyncNativePointer.prototype.toString.call(this);
        if (Number(this.address) <= 0) {
          return `SyncStruct { <cannot read fields: invalid or pseudo-handle address> } at ${hexAddr} (${length} bytes)`;
        }
        const fieldsStr = Object.keys(schema)
          .map((key) => {
            const val = (this as any)[key];
            if (
              val instanceof Uint8Array ||
              val instanceof Int8Array ||
              val instanceof Uint16Array ||
              val instanceof Int16Array ||
              val instanceof Uint32Array ||
              val instanceof Int32Array ||
              val instanceof Float32Array ||
              val instanceof Float64Array ||
              val instanceof BigInt64Array ||
              val instanceof BigUint64Array
            ) {
              return `${key}: [${val.toString()}]`;
            }
            return `${key}: ${val}`;
          })
          .join(', ');
        return `SyncStruct { ${fieldsStr} } at ${hexAddr} (${length} bytes)`;
      }
    };

    // Dynamically compile properties onto the prototype of CompiledClass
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
  }
  return CompiledClass;
}

export const SyncStruct: SyncStructConstructor = function <
  S extends StructSchema,
>(
  schema: S,
  address?: AddressLike,
  accessor?: ISyncMemoryAccessor,
): SyncStructType<S> {
  const CompiledClass = getCompiledClass(schema);
  return new CompiledClass(address, accessor) as any;
} as any;

SyncStruct.alloc = function <S extends StructSchema>(
  schema: S,
  accessor?: ISyncMemoryAccessor,
): SyncStructType<S> {
  const resolvedAccessor = accessor ?? localMemoryAccessor;
  const computed = compileStruct(schema);
  const length = computed.totalSize;

  const address = resolvedAccessor.allocSync(length);
  return new SyncStruct(schema, address, resolvedAccessor);
};

// -------------------------------------------------------------
// Struct (Async) Implementation
// -------------------------------------------------------------

export function getCompiledAsyncClass(schema: StructSchema) {
  if (!asyncClassCache) {
    asyncClassCache = new WeakMap<StructSchema, any>();
  }
  let AsyncCompiledClass = asyncClassCache.get(schema);
  if (!AsyncCompiledClass) {
    const computed = compileStruct(schema);
    const length = computed.totalSize;

    AsyncCompiledClass = class extends NativeMemory implements IStruct {
      public readonly _accessor: IMemoryAccessor;
      public readonly _backingBuffer?: Buffer;

      static async alloc(accessor?: IMemoryAccessor) {
        const resolvedAccessor = accessor ?? localMemoryAccessor;
        let address: AddressLike;
        if ('alloc' in resolvedAccessor) {
          address = await (resolvedAccessor as IMemoryAccessor).alloc(length);
        } else {
          address = (resolvedAccessor as ISyncMemoryAccessor).allocSync(length);
        }
        return new AsyncCompiledClass(address, resolvedAccessor);
      }

      static allocSync(accessor?: IMemoryAccessor) {
        const resolvedAccessor = accessor ?? localMemoryAccessor;
        if ('allocSync' in resolvedAccessor) {
          const address = (resolvedAccessor as ISyncMemoryAccessor).allocSync(
            length,
          );
          return new AsyncCompiledClass(address, resolvedAccessor);
        }
        throw new Error(
          'Synchronous allocation is not supported on this async-only MemoryAccessor.',
        );
      }

      constructor(
        addressOrAccessor?: AddressLike | IMemoryAccessor,
        accessor?: IMemoryAccessor,
      ) {
        let buffer: Buffer | undefined;
        let actualAddress: number | bigint;
        let resolvedAccessor: IMemoryAccessor;
        let initialValues: any = undefined;

        if (
          addressOrAccessor !== undefined &&
          addressOrAccessor !== null &&
          typeof addressOrAccessor === 'object'
        ) {
          if ('address' in addressOrAccessor) {
            resolvedAccessor = accessor ?? localMemoryAccessor;
            actualAddress = (addressOrAccessor as any).address;
          } else if (
            'read' in addressOrAccessor ||
            'alloc' in addressOrAccessor
          ) {
            resolvedAccessor = addressOrAccessor as any;
            addressOrAccessor = undefined;
            actualAddress = undefined as any;
          } else if (ArrayBuffer.isView(addressOrAccessor)) {
            buffer = Buffer.from(
              addressOrAccessor.buffer,
              addressOrAccessor.byteOffset,
              addressOrAccessor.byteLength,
            );
            actualAddress = Number(bunPtr(addressOrAccessor as any));
            resolvedAccessor = accessor ?? localMemoryAccessor;
          } else {
            initialValues = addressOrAccessor;
            addressOrAccessor = undefined;
            actualAddress = undefined as any;
            resolvedAccessor = accessor ?? localMemoryAccessor;
          }
        } else {
          actualAddress = addressOrAccessor as any;
          resolvedAccessor = accessor ?? localMemoryAccessor;
        }

        if (actualAddress === undefined) {
          if ((resolvedAccessor as any).isDirectLocal) {
            const u8 = new Uint8Array(length);
            buffer = Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength);
            actualAddress = Number(bunPtr(u8));
          } else {
            throw new Error(
              'Cannot implicitly allocate memory synchronously in Struct constructor. Please allocate memory asynchronously first using allocAsync(), then pass the resolved address to the Struct constructor.',
            );
          }
        }

        super(actualAddress as any, length);
        this._accessor = resolvedAccessor;
        if (buffer) {
          this._backingBuffer = buffer;
        }

        if (initialValues) {
          this.assign(initialValues);
        }
      }

      async assign(values: any): Promise<this> {
        if (!values) return this;
        for (const [k, v] of Object.entries(values)) {
          if (v !== undefined) {
            await this.set(k, v);
          }
        }
        return this;
      }

      async get(fieldName: string): Promise<any> {
        const field = computed.fields[fieldName];
        if (!field) {
          throw new Error(
            `Field '${fieldName}' does not exist in struct schema.`,
          );
        }
        return readFieldAsync(this, field);
      }

      async set(fieldName: string, value: any): Promise<void> {
        const field = computed.fields[fieldName];
        if (!field) {
          throw new Error(
            `Field '${fieldName}' does not exist in struct schema.`,
          );
        }
        await writeFieldAsync(this, field, value);
      }

      async getAsync(fieldName: string): Promise<any> {
        return this.get(fieldName);
      }

      async setAsync(fieldName: string, value: any): Promise<void> {
        await this.set(fieldName, value);
      }

      async toStringAsync(): Promise<string> {
        const hexAddr = NativePointer.prototype.toString.call(this);
        if (Number(this.address) <= 0) {
          return `Struct { <cannot read fields: invalid or pseudo-handle address> } at ${hexAddr} (${length} bytes)`;
        }
        const fieldPromises = Object.keys(schema).map(async (key) => {
          const val = await this.get(key);
          if (
            val instanceof Uint8Array ||
            val instanceof Int8Array ||
            val instanceof Uint16Array ||
            val instanceof Int16Array ||
            val instanceof Uint32Array ||
            val instanceof Int32Array ||
            val instanceof Float32Array ||
            val instanceof Float64Array ||
            val instanceof BigInt64Array ||
            val instanceof BigUint64Array
          ) {
            return `${key}: [${val.toString()}]`;
          }
          return `${key}: ${val}`;
        });
        const fieldsStr = (await Promise.all(fieldPromises)).join(', ');
        return `Struct { ${fieldsStr} } at ${hexAddr} (${length} bytes)`;
      }

      override toString(): string {
        const hexAddr = NativePointer.prototype.toString.call(this);
        return `Struct { <async fields: use await struct.toStringAsync() or await getters> } at ${hexAddr} (${length} bytes)`;
      }
    };

    // Dynamically compile properties onto the prototype of AsyncCompiledClass
    for (const key of Object.keys(computed.fields)) {
      Object.defineProperty(AsyncCompiledClass.prototype, key, {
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

    asyncClassCache.set(schema, AsyncCompiledClass);
  }
  return AsyncCompiledClass;
}

export const Struct: StructConstructor = function <S extends StructSchema>(
  schema: S,
  address?: AddressLike,
  accessor?: IMemoryAccessor,
): StructType<S> {
  const CompiledClass = getCompiledAsyncClass(schema);
  return new CompiledClass(address, accessor) as any;
} as any;

Struct.alloc = async function <S extends StructSchema>(
  schema: S,
  accessor?: IMemoryAccessor,
): Promise<StructType<S>> {
  const resolvedAccessor = accessor ?? localMemoryAccessor;
  const computed = compileStruct(schema);
  const length = computed.totalSize;

  let address: AddressLike;
  if ('alloc' in resolvedAccessor) {
    address = await (resolvedAccessor as IMemoryAccessor).alloc(length);
  } else {
    address = (resolvedAccessor as ISyncMemoryAccessor).allocSync(length);
  }

  return new Struct(schema, address, resolvedAccessor);
};
