import type { StructSchema } from '../types.js';
import {
  type IStructArena,
  isStructAllocation,
  isStructArena,
  LocalStructArena,
  localStructArena,
  resolveArenaAddress,
  type StructAllocation,
} from './arena.js';
import { getCompiledClass, Struct } from './compiled.js';
import { toCStructDefinition } from './field-io.js';
import type {
  InferStructSchema,
  IStruct,
  PlainStructType,
  StructClass,
  StructConstructor,
  StructInitArg,
  StructType,
} from './types.js';

export {
  Struct,
  LocalStructArena,
  localStructArena,
  isStructArena,
  isStructAllocation,
  resolveArenaAddress,
  toCStructDefinition,
  type IStructArena,
  type StructAllocation,
  type InferStructSchema,
  type IStruct,
  type PlainStructType,
  type StructClass,
  type StructConstructor,
  type StructInitArg,
  type StructType,
};

/**
 * Defines a synchronous compiled struct class from a C-ABI schema.
 *
 * Every instance wraps a host-accessible `DataView` allocated from either an
 * explicit arena (`new RECT(shm.arena)`), the active ambient arena inside
 * `run()`/`execute_code()` (e.g. `NShmArena` when `sharedMemory: true`), or
 * `localStructArena` by default.
 */
export function struct<S extends StructSchema>(schema: S): StructClass<S>;
export function struct<S extends StructSchema>(
  name: string,
  schema: S,
): StructClass<S>;
export function struct<S extends StructSchema>(
  first: string | S,
  second?: S,
): StructClass<S> {
  const name = typeof first === 'string' ? first : undefined;
  const schema = (name !== undefined ? second : first) as S;
  const CompiledClass = getCompiledClass(schema);

  if (name) {
    CompiledClass.structName = name;
  }

  CompiledClass.toCDefinition = function (
    overrideName?: string,
    classToNameMap?: Map<any, string>,
  ): string {
    const structName =
      overrideName ??
      CompiledClass.structName ??
      CompiledClass.name ??
      'Struct';
    const entries = classToNameMap ?? new Map<any, string>();
    if (!entries.has(CompiledClass)) entries.set(CompiledClass, structName);
    return toCStructDefinition(structName, schema, entries);
  };

  return CompiledClass as StructClass<S>;
}

/**
 * Defines a union class where all fields share offset 0.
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
  if (typeof first === 'string') {
    return struct(first, { ...second!, _isUnion: true });
  }
  return struct({ ...first, _isUnion: true });
}
