import type {
  AddressLike,
  IMemory,
  ISyncMemory,
  NativePointer,
  SyncNativePointer,
} from '../pointer.js';
import type {
  CType,
  CTypeStringToType,
  CTypeToReturnsType,
  StructSchema,
} from '../types.js';
import type { ComputedStruct } from '../ffi.js';
import type { IMemoryAccessor, ISyncMemoryAccessor } from '../iaccessor.js';

/**
 * Interface representing a native C structure with synchronous operations.
 */
export interface ISyncStruct<S extends StructSchema = any> extends ISyncMemory {
  readonly _view: DataView;
  readonly _accessor: ISyncMemoryAccessor;
  get(fieldName: string): any;
  set(fieldName: string, value: any): any;
  getAsync(fieldName: string): Promise<any>;
  setAsync(fieldName: string, value: any): Promise<void>;
  assign(values: Partial<PlainStructType<S>>): this;
}

/**
 * Interface representing a native C structure with asynchronous operations.
 */
export interface IStruct<S extends StructSchema = any> extends IMemory {
  readonly _accessor: IMemoryAccessor;
  get(fieldName: string): Promise<any>;
  set(fieldName: string, value: any): Promise<void>;
  getAsync(fieldName: string): Promise<any>;
  setAsync(fieldName: string, value: any): Promise<void>;
  toStringAsync(): Promise<string>;
  assign(values: Partial<PlainStructType<S>>): Promise<this>;
}

/**
 * Maps a StructSchema to an exact TypeScript object type.
 */
type MapArrayElementType<E> = E extends 'char' | 'CHAR' | 'BYTE'
  ? string
  : E extends 'i8' | 'int8_t'
    ? Int8Array
    : E extends 'u8' | 'uint8_t' | 'uchar'
      ? Uint8Array
      : E extends 'i16' | 'short' | 'SHORT'
        ? Int16Array
        : E extends 'u16' | 'ushort' | 'WORD'
          ? Uint16Array
          : E extends 'i32' | 'int' | 'DWORD' | 'BOOL' | 'LONG'
            ? Int32Array
            : E extends 'u32' | 'uint' | 'UINT'
              ? Uint32Array
              : E extends 'i64' | 'longlong' | 'LONGLONG'
                ? BigInt64Array
                : E extends
                      | 'u64'
                      | 'usize'
                      | 'size_t'
                      | 'UINT64'
                      | 'ptr'
                      | 'pointer'
                      | 'HANDLE'
                      | 'HWND'
                      | 'HMODULE'
                      | 'LPVOID'
                      | 'LPCVOID'
                      | 'LPDWORD'
                      | 'INT_PTR'
                  ? BigUint64Array
                  : any;

type ResolvePlainFieldType<T> = T extends keyof CTypeStringToType
  ? CTypeToReturnsType[CTypeStringToType[T]]
  : T extends CType
    ? CTypeToReturnsType[T]
    : T extends StructClass<infer SubSchema>
      ? PlainStructType<SubSchema>
      : T extends StructSchema
        ? PlainStructType<T>
        : any;

export type PlainStructType<S extends StructSchema> = {
  -readonly [K in keyof S]: ResolvePlainFieldType<S[K]>;
};

type ResolveFieldType<T> = T extends keyof CTypeStringToType
  ? CTypeToReturnsType[CTypeStringToType[T]]
  : T extends CType
    ? CTypeToReturnsType[T]
    : T extends StructClass<infer SubSchema>
      ? SyncStructType<SubSchema> | PlainStructType<SubSchema>
      : T extends StructSchema
        ? SyncStructType<T> | PlainStructType<T>
        : any;

type ResolveAsyncFieldType<T> = T extends keyof CTypeStringToType
  ? CTypeToReturnsType[CTypeStringToType[T]]
  : T extends CType
    ? CTypeToReturnsType[T]
    : T extends StructClass<infer SubSchema>
      ? StructType<SubSchema>
      : T extends StructSchema
        ? StructType<T>
        : any;

type MapFieldType<T> = T extends `${infer E}[${any}]`
  ? MapArrayElementType<E>
  : T extends [infer E, number]
    ? MapArrayElementType<E>
    : ResolveFieldType<T>;

type MapAsyncFieldType<T> = T extends `${infer E}[${any}]`
  ? Promise<MapArrayElementType<E>>
  : T extends [infer E, number]
    ? Promise<MapArrayElementType<E>>
    : Promise<ResolveAsyncFieldType<T>>;

export type InferStructSchema<S extends StructSchema> = {
  -readonly [K in keyof S]: MapFieldType<S[K]>;
};

export type SyncStructType<S extends StructSchema> = SyncNativePointer &
  ISyncStruct<S> &
  InferStructSchema<S> & {
    assign(values: Partial<PlainStructType<S>>): SyncStructType<S>;
  };

export type StructType<S extends StructSchema> = NativePointer &
  IStruct<S> & {
    -readonly [K in keyof S]: MapAsyncFieldType<S[K]>;
  } & {
    assign(values: Partial<PlainStructType<S>>): Promise<StructType<S>>;
  };

export interface SyncStructConstructor {
  <S extends StructSchema>(
    schema: S,
    address?: AddressLike,
    accessor?: ISyncMemoryAccessor,
  ): SyncStructType<S>;
  new <S extends StructSchema>(
    schema: S,
    address?: AddressLike,
    accessor?: ISyncMemoryAccessor,
  ): SyncStructType<S>;
  new <S extends StructSchema>(
    schema: S,
    values?: Partial<PlainStructType<S>>,
    accessor?: ISyncMemoryAccessor,
  ): SyncStructType<S>;
  alloc<S extends StructSchema>(
    schema: S,
    accessor?: ISyncMemoryAccessor,
  ): SyncStructType<S>;
}

export interface StructConstructor {
  <S extends StructSchema>(
    schema: S,
    address?: AddressLike,
    accessor?: IMemoryAccessor,
  ): StructType<S>;
  new <S extends StructSchema>(
    schema: S,
    address?: AddressLike,
    accessor?: IMemoryAccessor,
  ): StructType<S>;
  new <S extends StructSchema>(
    schema: S,
    values?: Partial<PlainStructType<S>>,
    accessor?: IMemoryAccessor,
  ): StructType<S>;
  alloc<S extends StructSchema>(
    schema: S,
    accessor?: IMemoryAccessor,
  ): Promise<StructType<S>>;
}

export interface StructClass<S extends StructSchema> {
  new (address?: AddressLike, accessor?: IMemoryAccessor): SyncStructType<S>;
  new (accessor?: IMemoryAccessor): SyncStructType<S>;
  new (
    values?: Partial<PlainStructType<S>>,
    accessor?: ISyncMemoryAccessor,
  ): SyncStructType<S>;
  (address?: AddressLike, accessor?: IMemoryAccessor): SyncStructType<S>;
  (accessor?: IMemoryAccessor): SyncStructType<S>;
  (
    values?: Partial<PlainStructType<S>>,
    accessor?: ISyncMemoryAccessor,
  ): SyncStructType<S>;

  alloc(values?: Partial<PlainStructType<S>>): Promise<StructType<S>>;
  alloc(
    accessor: IMemoryAccessor,
    values?: Partial<PlainStructType<S>>,
  ): Promise<StructType<S>>;
  alloc(
    accessor?: IMemoryAccessor,
    address?: AddressLike,
    values?: Partial<PlainStructType<S>>,
  ): Promise<StructType<S>>;

  allocSync(values?: Partial<PlainStructType<S>>): SyncStructType<S>;
  allocSync(
    accessor: ISyncMemoryAccessor,
    values?: Partial<PlainStructType<S>>,
  ): SyncStructType<S>;
  allocSync(
    accessor?: ISyncMemoryAccessor,
    address?: AddressLike,
    values?: Partial<PlainStructType<S>>,
  ): SyncStructType<S>;

  allocArray(
    count: number,
    values?: Partial<PlainStructType<S>>[],
  ): Promise<StructType<S>[]>;
  allocArray(
    accessor: IMemoryAccessor,
    count: number,
    values?: Partial<PlainStructType<S>>[],
  ): Promise<StructType<S>[]>;
  allocArray(
    accessor?: IMemoryAccessor,
    address?: AddressLike,
    count?: number,
    values?: Partial<PlainStructType<S>>[],
  ): Promise<StructType<S>[]>;

  allocArraySync(
    count: number,
    values?: Partial<PlainStructType<S>>[],
  ): SyncStructType<S>[];
  allocArraySync(
    accessor: ISyncMemoryAccessor,
    count: number,
    values?: Partial<PlainStructType<S>>[],
  ): SyncStructType<S>[];
  allocArraySync(
    accessor?: ISyncMemoryAccessor,
    address?: AddressLike,
    count?: number,
    values?: Partial<PlainStructType<S>>[],
  ): SyncStructType<S>[];

  readonly schema: S;
  readonly computed: ComputedStruct<S>;
  readonly isStructClass: true;
}
