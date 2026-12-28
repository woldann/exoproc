import { mapFFITypeToC, normalizeType, type StructSchema } from '../types.js';
import type { ComputedStructField } from '../ffi.js';
import { getCompiledClass } from './compiled.js';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function getTypedArrayConstructor(type: any) {
  const norm = normalizeType(type);
  switch (norm) {
    case 'i8':
      return Int8Array;
    case 'u8':
      return Uint8Array;
    case 'i16':
      return Int16Array;
    case 'u16':
      return Uint16Array;
    case 'i32':
      return Int32Array;
    case 'u32':
      return Uint32Array;
    case 'i64':
      return BigInt64Array;
    case 'u64':
      return BigUint64Array;
    case 'f32':
      return Float32Array;
    case 'f64':
      return Float64Array;
    case 'ptr':
      return BigUint64Array;
    case 'cstring':
      return Uint8Array;
    default:
      return Uint8Array;
  }
}

function isStringArray(type: any): boolean {
  if (typeof type === 'string') {
    const t = type.toLowerCase();
    return t === 'char' || t === 'uchar';
  }
  return false;
}

function toBigIntFieldValue(value: any): bigint {
  if (value === null || value === undefined) return 0n;
  if (typeof value === 'object' && 'address' in value) {
    return BigInt(Number(value.address));
  }
  return BigInt(value);
}

/**
 * Returns a child struct view sharing the exact same backing `DataView` slice
 * (and revocation guard) as `parent`.
 */
function createNestedStructView(parent: any, field: ComputedStructField): any {
  const { type, offset, size } = field;
  const view = new DataView(
    parent._view.buffer,
    parent._view.byteOffset + offset,
    size,
  );
  const allocation = {
    address: Number(parent.address) + offset,
    view,
    buffer: parent._backingBuffer
      ? parent._backingBuffer.subarray(offset, offset + size)
      : undefined,
    isRevoked: parent._isRevoked,
  };
  if (typeof type === 'function' && 'isStructClass' in type) {
    return new type(allocation);
  }
  return new (getCompiledClass(type as StructSchema))(allocation);
}

/** Reads a single struct field directly from `instance._view`. */
export function readField(instance: any, field: ComputedStructField): any {
  const { type, offset, isArray, arrayLength, arrayElementType } = field;
  const view: DataView = instance._view;

  if (
    (typeof type === 'function' && 'isStructClass' in type) ||
    (typeof type === 'object' && type !== null && !Array.isArray(type))
  ) {
    return createNestedStructView(instance, field);
  }

  if (isArray) {
    const len = arrayLength!;
    if (isStringArray(arrayElementType)) {
      const bytes = new Uint8Array(view.buffer, view.byteOffset + offset, len);
      const nullIdx = bytes.indexOf(0);
      return textDecoder.decode(
        nullIdx === -1 ? bytes : bytes.subarray(0, nullIdx),
      );
    }
    const TypedArray = getTypedArrayConstructor(arrayElementType);
    return new TypedArray(
      view.buffer as ArrayBuffer,
      view.byteOffset + offset,
      len,
    );
  }

  const normType = normalizeType(type as any);
  switch (normType) {
    case 'i8':
      return view.getInt8(offset);
    case 'u8':
      return view.getUint8(offset);
    case 'i16':
      return view.getInt16(offset, true);
    case 'u16':
      return view.getUint16(offset, true);
    case 'i32':
      return view.getInt32(offset, true);
    case 'u32':
      return view.getUint32(offset, true);
    case 'i64':
      return view.getBigInt64(offset, true);
    case 'u64':
      return view.getBigUint64(offset, true);
    case 'f32':
      return view.getFloat32(offset, true);
    case 'f64':
      return view.getFloat64(offset, true);
    case 'ptr':
      return Number(view.getBigUint64(offset, true));
    default:
      throw new Error(`Unsupported struct field type for reading: ${type}`);
  }
}

/** Writes a single struct field directly into `instance._view`. */
export function writeField(
  instance: any,
  field: ComputedStructField,
  value: any,
): void {
  const { type, offset, isArray, arrayLength, arrayElementType } = field;
  const view: DataView = instance._view;

  if (
    (typeof type === 'function' && 'isStructClass' in type) ||
    (typeof type === 'object' && type !== null && !Array.isArray(type))
  ) {
    const nested = createNestedStructView(instance, field);
    if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) {
        if (v !== undefined) nested[k] = v;
      }
    }
    return;
  }

  if (isArray) {
    const len = arrayLength!;
    if (isStringArray(arrayElementType)) {
      const encoded = textEncoder.encode(String(value ?? ''));
      const dst = new Uint8Array(view.buffer, view.byteOffset + offset, len);
      dst.fill(0);
      dst.set(encoded.subarray(0, Math.min(encoded.length, len)));
      return;
    }
    const TypedArray = getTypedArrayConstructor(arrayElementType);
    const dst = new TypedArray(
      view.buffer as ArrayBuffer,
      view.byteOffset + offset,
      len,
    );
    if (Array.isArray(value) || ArrayBuffer.isView(value)) {
      dst.set(
        (value as any).length > len
          ? ((value as any).subarray?.(0, len) ??
              Array.from(value as any).slice(0, len))
          : value,
      );
    } else if (value && typeof value.length === 'number') {
      const count = Math.min(len, value.length);
      for (let i = 0; i < count; i++) {
        dst[i] = value[i];
      }
    }
    return;
  }

  const normType = normalizeType(type as any);
  switch (normType) {
    case 'i8':
      view.setInt8(offset, Number(value));
      return;
    case 'u8':
      view.setUint8(offset, Number(value));
      return;
    case 'i16':
      view.setInt16(offset, Number(value), true);
      return;
    case 'u16':
      view.setUint16(offset, Number(value), true);
      return;
    case 'i32':
      view.setInt32(offset, Number(value), true);
      return;
    case 'u32':
      view.setUint32(offset, Number(value), true);
      return;
    case 'i64':
      view.setBigInt64(offset, toBigIntFieldValue(value), true);
      return;
    case 'u64':
      view.setBigUint64(offset, toBigIntFieldValue(value), true);
      return;
    case 'f32':
      view.setFloat32(offset, Number(value), true);
      return;
    case 'f64':
      view.setFloat64(offset, Number(value), true);
      return;
    case 'ptr':
      view.setBigUint64(offset, toBigIntFieldValue(value), true);
      return;
    default:
      throw new Error(`Unsupported struct field type for writing: ${type}`);
  }
}

export function resolveFieldCDeclaration(
  key: string,
  type: any,
  classToName: Map<any, string>,
): string {
  let isArray = false;
  let arrayLen = 0;
  let baseType = type;

  if (Array.isArray(baseType)) {
    isArray = true;
    arrayLen = baseType[1];
    baseType = baseType[0];
  } else if (typeof baseType === 'string') {
    const arrayMatch = baseType.match(/^(.+)\[([0-9]+)\]$/);
    if (arrayMatch && arrayMatch[1] && arrayMatch[2]) {
      isArray = true;
      baseType = arrayMatch[1].trim();
      arrayLen = parseInt(arrayMatch[2], 10);
    }
  }

  let typeStr = '';
  if (typeof baseType === 'function' && (baseType as any).isStructClass) {
    typeStr =
      classToName.get(baseType) ??
      (baseType as any).structName ??
      (baseType as any).name ??
      'Struct';
  } else if (typeof baseType === 'object' && baseType !== null) {
    const fieldsStrs: string[] = [];
    const isUnion = !!(baseType as any)._isUnion;
    for (const [subKey, subType] of Object.entries(baseType)) {
      if (subKey === '_isUnion') continue;
      fieldsStrs.push(
        `    ${resolveFieldCDeclaration(subKey, subType, classToName)}`,
      );
    }
    typeStr = `${isUnion ? 'union' : 'struct'} {\n${fieldsStrs.join('\n')}\n  }`;
  } else {
    typeStr = mapFFITypeToC(baseType);
  }

  return isArray ? `${typeStr} ${key}[${arrayLen}];` : `${typeStr} ${key};`;
}

export function toCStructDefinition(
  structName: string,
  schema: StructSchema,
  classToName: Map<any, string> = new Map(),
): string {
  const fieldsStrs: string[] = [];
  const isUnion = !!schema._isUnion;
  for (const [key, type] of Object.entries(schema)) {
    if (key === '_isUnion') continue;
    fieldsStrs.push(`  ${resolveFieldCDeclaration(key, type, classToName)}`);
  }
  return `typedef ${isUnion ? 'union' : 'struct'} {\n${fieldsStrs.join('\n')}\n} ${structName};`;
}
