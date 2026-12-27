import { type AddressLike, localMemoryAccessor } from '../pointer.js';
import type { StructSchema } from '../types.js';
import { compileStruct } from '../ffi.js';
import type { IMemoryAccessor, ISyncMemoryAccessor } from '../iaccessor.js';
import { toCStructDefinition } from './field-io.js';
import {
  getCompiledAsyncClass,
  getCompiledClass,
  Struct,
  SyncStruct,
} from './compiled.js';
import type {
  InferStructSchema,
  IStruct,
  ISyncStruct,
  PlainStructType,
  StructClass,
  StructConstructor,
  StructType,
  SyncStructConstructor,
  SyncStructType,
} from './types.js';

export {
  Struct,
  SyncStruct,
  toCStructDefinition,
  type InferStructSchema,
  type IStruct,
  type ISyncStruct,
  type PlainStructType,
  type StructClass,
  type StructConstructor,
  type StructType,
  type SyncStructConstructor,
  type SyncStructType,
};

export function struct<S extends StructSchema>(schema: S): StructClass<S>;
export function struct<S extends StructSchema>(
  name: string,
  schema: S,
): StructClass<S>;
export function struct<S extends StructSchema>(
  first: string | S,
  second?: S,
): StructClass<S> {
  const schema = (typeof first === 'string' ? second : first) as S;
  const CompiledClass = getCompiledClass(schema);
  const AsyncCompiledClass = getCompiledAsyncClass(schema);

  const computed = compileStruct(schema);

  (CompiledClass as any).schema = schema;
  (CompiledClass as any).computed = computed;
  (CompiledClass as any).isStructClass = true;

  (AsyncCompiledClass as any).schema = schema;
  (AsyncCompiledClass as any).computed = computed;
  (AsyncCompiledClass as any).isStructClass = true;

  (CompiledClass as any).alloc = async function (
    ...args: any[]
  ): Promise<StructType<S>> {
    let resolvedAccessor: IMemoryAccessor = localMemoryAccessor;
    let actualAddress: AddressLike | undefined = undefined;
    let initialValues: any = undefined;

    if (args.length === 1) {
      if (
        args[0] &&
        typeof args[0] === 'object' &&
        !('read' in args[0]) &&
        !('readSync' in args[0]) &&
        !('alloc' in args[0]) &&
        !('allocSync' in args[0])
      ) {
        initialValues = args[0];
      } else {
        resolvedAccessor = args[0] ?? localMemoryAccessor;
      }
    } else if (args.length === 2) {
      const first = args[0];
      const second = args[1];
      if (
        first &&
        typeof first === 'object' &&
        ('read' in first ||
          'readSync' in first ||
          'alloc' in first ||
          'allocSync' in first)
      ) {
        resolvedAccessor = first;
        if (second && typeof second === 'object' && !('address' in second)) {
          initialValues = second;
        } else {
          actualAddress = second;
        }
      } else {
        actualAddress = first;
        initialValues = second;
      }
    } else if (args.length === 3) {
      resolvedAccessor = args[0];
      actualAddress = args[1];
      initialValues = args[2];
    }

    const length = computed.totalSize;
    if (actualAddress === undefined) {
      if ('alloc' in resolvedAccessor) {
        actualAddress = await (resolvedAccessor as IMemoryAccessor).alloc(
          length,
        );
      } else {
        actualAddress = (resolvedAccessor as ISyncMemoryAccessor).allocSync(
          length,
        );
      }
    }

    const instance = new AsyncCompiledClass(
      actualAddress,
      resolvedAccessor,
    ) as any;
    if (initialValues) {
      await instance.assign(initialValues);
    }
    return instance;
  };

  (CompiledClass as any).allocSync = function (
    ...args: any[]
  ): SyncStructType<S> {
    let resolvedAccessor: ISyncMemoryAccessor = localMemoryAccessor;
    let actualAddress: AddressLike | undefined = undefined;
    let initialValues: any = undefined;

    if (args.length === 1) {
      if (
        args[0] &&
        typeof args[0] === 'object' &&
        !('readSync' in args[0]) &&
        !('allocSync' in args[0])
      ) {
        initialValues = args[0];
      } else {
        resolvedAccessor = args[0] ?? localMemoryAccessor;
      }
    } else if (args.length === 2) {
      const first = args[0];
      const second = args[1];
      if (
        first &&
        typeof first === 'object' &&
        ('readSync' in first || 'allocSync' in first)
      ) {
        resolvedAccessor = first;
        if (second && typeof second === 'object' && !('address' in second)) {
          initialValues = second;
        } else {
          actualAddress = second;
        }
      } else {
        actualAddress = first;
        initialValues = second;
      }
    } else if (args.length === 3) {
      resolvedAccessor = args[0];
      actualAddress = args[1];
      initialValues = args[2];
    }

    const length = computed.totalSize;
    if (actualAddress === undefined) {
      actualAddress = resolvedAccessor.allocSync(length);
    }

    const instance = new CompiledClass(actualAddress, resolvedAccessor) as any;
    if (initialValues) {
      instance.assign(initialValues);
    }
    return instance;
  };

  (CompiledClass as any).allocArraySync = function (
    ...args: any[]
  ): SyncStructType<S>[] {
    let resolvedAccessor: ISyncMemoryAccessor = localMemoryAccessor;
    let actualAddress: AddressLike | undefined = undefined;
    let count = 0;
    let initialValues: any[] | undefined = undefined;

    if (args.length === 1) {
      count = args[0];
    } else if (args.length === 2) {
      if (
        args[0] &&
        typeof args[0] === 'object' &&
        ('readSync' in args[0] || 'allocSync' in args[0])
      ) {
        resolvedAccessor = args[0];
        count = args[1];
      } else {
        count = args[0];
        initialValues = args[1];
      }
    } else if (args.length === 3) {
      if (
        args[0] &&
        typeof args[0] === 'object' &&
        ('readSync' in args[0] || 'allocSync' in args[0])
      ) {
        resolvedAccessor = args[0];
        count = args[1];
        initialValues = args[2];
      } else {
        actualAddress = args[0];
        count = args[1];
        initialValues = args[2];
      }
    } else if (args.length === 4) {
      resolvedAccessor = args[0];
      actualAddress = args[1];
      count = args[2];
      initialValues = args[3];
    }

    const itemSize = computed.totalSize;
    const totalSize = itemSize * count;

    if (actualAddress == null) {
      actualAddress = resolvedAccessor.allocSync(totalSize);
    }

    const baseAddrNum =
      typeof actualAddress === 'object' &&
      actualAddress !== null &&
      'address' in actualAddress
        ? Number(actualAddress.address)
        : Number(actualAddress!);

    const instances: SyncStructType<S>[] = [];
    for (let i = 0; i < count; i++) {
      const offsetAddr = baseAddrNum + i * itemSize;
      const instance = new CompiledClass(offsetAddr, resolvedAccessor) as any;
      if (initialValues && initialValues[i]) {
        instance.assign(initialValues[i]);
      }
      instances.push(instance);
    }
    return instances;
  };

  (CompiledClass as any).allocArray = async function (
    ...args: any[]
  ): Promise<StructType<S>[]> {
    let resolvedAccessor: IMemoryAccessor = localMemoryAccessor;
    let actualAddress: AddressLike | undefined = undefined;
    let count = 0;
    let initialValues: any[] | undefined = undefined;

    if (args.length === 1) {
      count = args[0];
    } else if (args.length === 2) {
      if (
        args[0] &&
        typeof args[0] === 'object' &&
        ('read' in args[0] || 'alloc' in args[0])
      ) {
        resolvedAccessor = args[0];
        count = args[1];
      } else {
        count = args[0];
        initialValues = args[1];
      }
    } else if (args.length === 3) {
      if (
        args[0] &&
        typeof args[0] === 'object' &&
        ('read' in args[0] || 'alloc' in args[0])
      ) {
        resolvedAccessor = args[0];
        count = args[1];
        initialValues = args[2];
      } else {
        actualAddress = args[0];
        count = args[1];
        initialValues = args[2];
      }
    } else if (args.length === 4) {
      resolvedAccessor = args[0];
      actualAddress = args[1];
      count = args[2];
      initialValues = args[3];
    }

    const itemSize = computed.totalSize;
    const totalSize = itemSize * count;

    if (actualAddress == null) {
      if ('alloc' in resolvedAccessor) {
        actualAddress = await (resolvedAccessor as IMemoryAccessor).alloc(
          totalSize,
        );
      } else {
        actualAddress = (resolvedAccessor as ISyncMemoryAccessor).allocSync(
          totalSize,
        );
      }
    }

    const baseAddrNum =
      typeof actualAddress === 'object' &&
      actualAddress !== null &&
      'address' in actualAddress
        ? Number(actualAddress.address)
        : Number(actualAddress!);

    const instances: StructType<S>[] = [];
    for (let i = 0; i < count; i++) {
      const offsetAddr = baseAddrNum + i * itemSize;
      const instance = new AsyncCompiledClass(
        offsetAddr,
        resolvedAccessor,
      ) as any;
      if (initialValues && initialValues[i]) {
        await instance.assign(initialValues[i]);
      }
      instances.push(instance);
    }
    return instances;
  };

  const toCDef = function (
    name?: string,
    classToNameMap?: Map<any, string>,
  ): string {
    const structName =
      name ??
      (CompiledClass as any).structName ??
      CompiledClass.name ??
      'Struct';
    const entries = classToNameMap ?? new Map<any, string>();
    if (!entries.has(CompiledClass)) entries.set(CompiledClass, structName);
    if (!entries.has(AsyncCompiledClass))
      entries.set(AsyncCompiledClass, structName);
    return toCStructDefinition(structName, schema, entries);
  };
  (CompiledClass as any).toCDefinition = toCDef;
  (AsyncCompiledClass as any).toCDefinition = toCDef;

  return CompiledClass as any;
}

/**
 * High-level union factory that returns a dynamically compiled class.
 * All fields in a union share the same memory location (offset 0).
 */
export function union<S extends StructSchema>(schema: S): StructClass<S>;
export function union<S extends StructSchema>(
  name: string,
  schema: S,
): StructClass<S>;
export function union<S extends StructSchema>(
  first: string | S,
  second?: S,
): StructClass<S> {
  const schema = (typeof first === 'string' ? second : first) as S;
  return struct({ ...schema, _isUnion: true });
}
