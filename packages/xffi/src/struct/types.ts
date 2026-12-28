import type { ComputedStruct } from '../ffi.js';
import type { AddressLike, IMemory, NativePointer } from '../pointer.js';
import type {
  CType,
  CTypeStringToType,
  CTypeToReturnsType,
  StructSchema,
} from '../types.js';
import type { IStructArena, StructAllocation } from './arena.js';

/**
 * Interface representing a synchronous native C struct backed by a host-accessible
 * `DataView` (either a local `Buffer` or a cross-process shared-memory slab view).
 */
export interface IStruct<
  S extends StructSchema = StructSchema,
> extends IMemory {
  /** Host-side DataView used for direct ~1 ns synchronous field reads/writes. */
  readonly _view: DataView;
  /** Underlying Buffer view when available (used for zero-copy marshalling). */
  readonly _backingBuffer?: Buffer;
  /** Arena that owns this allocation, if allocated via an arena. */
  readonly _arena?: IStructArena;

  /** Reads a field synchronously from the backing view. */
  get<K extends keyof S>(fieldName: K): InferStructSchema<S>[K];
  get(fieldName: string): any;

  /** Writes a field synchronously to the backing view. */
  set<K extends keyof S>(fieldName: K, value: any): void;
  set(fieldName: string, value: any): void;

  /** Assigns multiple field values synchronously and returns `this`. */
  assign(values: Partial<PlainStructType<S>>): this;

  /** Copies raw bytes directly into this struct's backing view. */
  copyFrom(data: Uint8Array, offset?: number): void;

  /** Returns a zero-copy `Buffer` view over this struct's backing bytes. */
  toBuffer(): Buffer;

  /** Returns a plain JSON-serializable object containing all field values. */
  toJSON(): Record<string, any>;

  /** Reads raw bytes directly from this struct's backing view. */
  readSync(size: number, offset?: number): Buffer;

  /** Writes raw bytes directly into this struct's backing view. */
  writeSync(data: Buffer | Uint8Array, offset?: number): number;

  /** Releases this struct synchronously back to its owning arena (if any). */
  freeSync(): boolean;

  /** Releases this struct back to its owning arena (or optional accessor). */
  free(accessor?: any): Promise<boolean>;

  /** Releases this struct synchronously back to its owning arena (if any). */
  dispose(): void;

  /** Disposable support (`using s = new RECT()`). */
  [Symbol.dispose](): void;
}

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
              : E extends 'f32' | 'float'
                ? Float32Array
                : E extends 'f64' | 'double'
                  ? Float64Array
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
      ? StructType<SubSchema>
      : T extends StructSchema
        ? StructType<T>
        : any;

type MapFieldType<T> = T extends `${infer E}[${any}]`
  ? MapArrayElementType<E>
  : T extends readonly [infer E, number]
    ? MapArrayElementType<E>
    : ResolveFieldType<T>;

export type InferStructSchema<S extends StructSchema> = {
  -readonly [K in keyof S]: MapFieldType<S[K]>;
};

export type StructType<S extends StructSchema> = NativePointer &
  IStruct<S> &
  InferStructSchema<S> & {
    assign(values: Partial<PlainStructType<S>>): StructType<S>;
  };

export type StructInitArg<S extends StructSchema> =
  | IStructArena
  | StructAllocation
  | ArrayBufferView
  | AddressLike
  | Partial<PlainStructType<S>>;

export interface StructConstructor {
  <S extends StructSchema>(
    schema: S,
    sourceOrValues?: StructInitArg<S>,
    values?: Partial<PlainStructType<S>>,
  ): StructType<S>;
  new <S extends StructSchema>(
    schema: S,
    sourceOrValues?: StructInitArg<S>,
    values?: Partial<PlainStructType<S>>,
  ): StructType<S>;
  alloc<S extends StructSchema>(
    schema: S,
    arenaOrValues?: IStructArena | Partial<PlainStructType<S>>,
    values?: Partial<PlainStructType<S>>,
  ): StructType<S>;
}

export interface StructClass<S extends StructSchema> {
  new (
    sourceOrValues?: StructInitArg<S>,
    values?: Partial<PlainStructType<S>>,
  ): StructType<S>;
  (
    sourceOrValues?: StructInitArg<S>,
    values?: Partial<PlainStructType<S>>,
  ): StructType<S>;

  alloc(values?: Partial<PlainStructType<S>>): StructType<S>;
  alloc(
    arena: IStructArena,
    values?: Partial<PlainStructType<S>>,
  ): StructType<S>;

  allocArray(
    count: number,
    values?: Partial<PlainStructType<S>>[],
  ): StructType<S>[];
  allocArray(
    arena: IStructArena,
    count: number,
    values?: Partial<PlainStructType<S>>[],
  ): StructType<S>[];

  offsetOf<K extends keyof S>(fieldName: K): number;
  offsetOf(fieldName: string): number;

  toCDefinition(name?: string, classToNameMap?: Map<any, string>): string;

  readonly size: number;
  readonly schema: S;
  readonly computed: ComputedStruct<S>;
  readonly isStructClass: true;
}
