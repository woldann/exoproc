import { mapFFITypeToC, normalizeType, type StructSchema } from '../types.js';
import { type ComputedStructField, sizeof } from '../ffi.js';
import type { IMemoryAccessor, ISyncMemoryAccessor } from '../iaccessor.js';
import { getCompiledAsyncClass, getCompiledClass } from './compiled.js';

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
      return Uint8Array; // Allow reading string memory as bytes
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

export function readField(instance: any, field: ComputedStructField): any {
  const { type, offset, isArray, arrayLength, arrayElementType } = field;
  const address = Number(instance.address);
  const accessor: ISyncMemoryAccessor = instance._accessor;

  if (typeof type === 'function' && 'isStructClass' in type) {
    return new type(address + offset, accessor);
  }
  if (typeof type === 'object' && type !== null && !Array.isArray(type)) {
    return new (getCompiledClass(type as any))(address + offset, accessor);
  }

  const normType = normalizeType(type as any);

  if (
    (accessor as any).isDirectLocal &&
    instance._view &&
    instance._view.byteLength > 0
  ) {
    if (isArray) {
      if (isStringArray(arrayElementType)) {
        const buf = new Uint8Array(
          instance._view.buffer,
          instance._view.byteOffset + offset,
          arrayLength!,
        );
        let end = buf.indexOf(0);
        if (end === -1) end = arrayLength!;
        return new TextDecoder().decode(buf.subarray(0, end));
      } else {
        const TypedArray: any = getTypedArrayConstructor(arrayElementType);
        return new TypedArray(
          instance._view.buffer,
          instance._view.byteOffset + offset,
          arrayLength,
        );
      }
    }

    switch (normType) {
      case 'i8':
        return instance._view.getInt8(offset);
      case 'u8':
        return instance._view.getUint8(offset);
      case 'i16':
        return instance._view.getInt16(offset, true);
      case 'u16':
        return instance._view.getUint16(offset, true);
      case 'i32':
        return instance._view.getInt32(offset, true);
      case 'u32':
        return instance._view.getUint32(offset, true);
      case 'i64':
        return instance._view.getBigInt64(offset, true);
      case 'u64':
        return instance._view.getBigUint64(offset, true);
      case 'f32':
        return instance._view.getFloat32(offset, true);
      case 'f64':
        return instance._view.getFloat64(offset, true);
      case 'ptr':
        return Number(instance._view.getBigUint64(offset, true));
      default:
        throw new Error(`Unsupported struct field type for reading: ${type}`);
    }
  }

  if (isArray) {
    if (isStringArray(arrayElementType)) {
      const buf = accessor.readSync(address + offset, arrayLength!);
      let end = buf.indexOf(0);
      if (end === -1) end = arrayLength!;
      return new TextDecoder().decode(buf.subarray(0, end));
    } else {
      const buf = accessor.readSync(
        address + offset,
        sizeof(arrayElementType) * arrayLength!,
      );
      const TypedArray: any = getTypedArrayConstructor(arrayElementType);
      return new TypedArray(buf.buffer, buf.byteOffset, arrayLength);
    }
  }

  switch (normType) {
    case 'i8':
      return accessor.readInt8Sync(address, offset);
    case 'u8':
      return accessor.readUInt8Sync(address, offset);
    case 'i16':
      return accessor.readInt16Sync(address, offset);
    case 'u16':
      return accessor.readUInt16Sync(address, offset);
    case 'i32':
      return accessor.readInt32Sync(address, offset);
    case 'u32':
      return accessor.readUInt32Sync(address, offset);
    case 'i64':
      return accessor.readInt64Sync(address, offset);
    case 'u64':
      return accessor.readUInt64Sync(address, offset);
    case 'f32':
      return accessor.readFloatSync(address, offset);
    case 'f64':
      return accessor.readDoubleSync(address, offset);
    case 'ptr':
      return accessor.readPointerSync(address, offset);
    default:
      throw new Error(`Unsupported struct field type for reading: ${type}`);
  }
}

/**
 * Resolves a struct field value into a `bigint` for `i64`/`u64`/`ptr` writes.
 * `null`/`undefined` (a NULL pointer -- a routine value for optional `ptr`
 * fields like `lpReserved`) map to `0n` rather than throwing, and a
 * pointer-like object (anything with an `address` property) resolves via
 * that address, matching how such objects are already handled elsewhere in
 * this file.
 */
function toBigIntFieldValue(value: any): bigint {
  if (value === null || value === undefined) return 0n;
  if (typeof value === 'object' && 'address' in value) {
    return BigInt(Number(value.address));
  }
  return BigInt(value);
}

export function writeField(
  instance: any,
  field: ComputedStructField,
  value: any,
): void {
  const { type, offset, isArray, arrayLength, arrayElementType } = field;
  const address = Number(instance.address);
  const accessor: ISyncMemoryAccessor = instance._accessor;

  if (typeof type === 'function' && 'isStructClass' in type) {
    const nested = new type(address + offset, accessor);
    for (const [k, v] of Object.entries(value)) {
      nested[k] = v;
    }
    return;
  }
  if (typeof type === 'object' && type !== null && !Array.isArray(type)) {
    const nested = new (getCompiledClass(type as any))(
      address + offset,
      accessor,
    );
    for (const [k, v] of Object.entries(value)) {
      nested[k] = v;
    }
    return;
  }

  const normType = normalizeType(type as any);

  if (
    (accessor as any).isDirectLocal &&
    instance._view &&
    instance._view.byteLength > 0
  ) {
    if (isArray) {
      if (isStringArray(arrayElementType)) {
        const encoded = new TextEncoder().encode(String(value));
        const viewBytes = new Uint8Array(
          instance._view.buffer,
          instance._view.byteOffset + offset,
          arrayLength!,
        );
        viewBytes.fill(0);
        viewBytes.set(
          encoded.subarray(0, Math.min(encoded.length, arrayLength!)),
        );
        return;
      } else {
        const TypedArray: any = getTypedArrayConstructor(arrayElementType);
        const destArray = new TypedArray(
          instance._view.buffer,
          instance._view.byteOffset + offset,
          arrayLength!,
        );
        if (Array.isArray(value) || ArrayBuffer.isView(value)) {
          destArray.set(value as any);
        } else {
          for (let i = 0; i < Math.min(arrayLength!, value.length || 0); i++) {
            destArray[i] = value[i];
          }
        }
        return;
      }
    }

    switch (normType) {
      case 'i8':
        instance._view.setInt8(offset, Number(value));
        return;
      case 'u8':
        instance._view.setUint8(offset, Number(value));
        return;
      case 'i16':
        instance._view.setInt16(offset, Number(value), true);
        return;
      case 'u16':
        instance._view.setUint16(offset, Number(value), true);
        return;
      case 'i32':
        instance._view.setInt32(offset, Number(value), true);
        return;
      case 'u32':
        instance._view.setUint32(offset, Number(value), true);
        return;
      case 'i64':
        instance._view.setBigInt64(offset, toBigIntFieldValue(value), true);
        return;
      case 'u64':
        instance._view.setBigUint64(offset, toBigIntFieldValue(value), true);
        return;
      case 'f32':
        instance._view.setFloat32(offset, Number(value), true);
        return;
      case 'f64':
        instance._view.setFloat64(offset, Number(value), true);
        return;
      case 'ptr':
        instance._view.setBigUint64(offset, toBigIntFieldValue(value), true);
        return;
      default:
        throw new Error(`Unsupported struct field type for writing: ${type}`);
    }
  }

  if (isArray) {
    if (isStringArray(arrayElementType)) {
      const encoded = new TextEncoder().encode(String(value));
      const buf = Buffer.alloc(arrayLength!);
      buf.set(encoded.subarray(0, arrayLength!));
      accessor.writeSync(address + offset, buf);
      return;
    } else {
      const TypedArray: any = getTypedArrayConstructor(arrayElementType);

      let sourceArray: any;
      if (Array.isArray(value) || ArrayBuffer.isView(value)) {
        sourceArray = new TypedArray(value);
      } else {
        sourceArray = new TypedArray(arrayLength!);
        for (let i = 0; i < Math.min(arrayLength!, value.length || 0); i++) {
          sourceArray[i] = value[i];
        }
      }

      const buf = Buffer.from(
        sourceArray.buffer,
        sourceArray.byteOffset,
        sourceArray.byteLength,
      );
      accessor.writeSync(address + offset, buf);
      return;
    }
  }

  // Resolve pointers to address number
  let valToWrite = value;
  if (normType === 'ptr') {
    if (typeof value === 'object' && value !== null && 'address' in value) {
      valToWrite = Number(value.address);
    } else {
      valToWrite = Number(value);
    }
  }

  switch (normType) {
    case 'i8':
      accessor.writeInt8Sync(address, Number(valToWrite), offset);
      break;
    case 'u8':
      accessor.writeUInt8Sync(address, Number(valToWrite), offset);
      break;
    case 'i16':
      accessor.writeInt16Sync(address, Number(valToWrite), offset);
      break;
    case 'u16':
      accessor.writeUInt16Sync(address, Number(valToWrite), offset);
      break;
    case 'i32':
      accessor.writeInt32Sync(address, Number(valToWrite), offset);
      break;
    case 'u32':
      accessor.writeUInt32Sync(address, Number(valToWrite), offset);
      break;
    case 'i64':
      accessor.writeInt64Sync(address, toBigIntFieldValue(valToWrite), offset);
      break;
    case 'u64':
      accessor.writeUInt64Sync(address, toBigIntFieldValue(valToWrite), offset);
      break;
    case 'f32':
      accessor.writeFloatSync(address, Number(valToWrite), offset);
      break;
    case 'f64':
      accessor.writeDoubleSync(address, Number(valToWrite), offset);
      break;
    case 'ptr':
      accessor.writePointerSync(address, Number(valToWrite), offset);
      break;
    default:
      throw new Error(`Unsupported struct field type for writing: ${type}`);
  }
}

export async function readFieldAsync(
  instance: any,
  field: ComputedStructField,
): Promise<any> {
  const { type, offset, isArray, arrayLength, arrayElementType } = field;
  const address = Number(instance.address);
  const accessor = instance._accessor;

  if (typeof type === 'function' && 'isStructClass' in type) {
    const AsyncClass = getCompiledAsyncClass((type as any).schema);
    return new AsyncClass(address + offset, accessor);
  }
  if (typeof type === 'object' && type !== null && !Array.isArray(type)) {
    const AsyncClass = getCompiledAsyncClass(type as any);
    return new AsyncClass(address + offset, accessor);
  }

  const normType = normalizeType(type as any);

  if (isArray) {
    if (isStringArray(arrayElementType)) {
      const buf = await ('read' in accessor
        ? (accessor as IMemoryAccessor).read(address + offset, arrayLength!)
        : (accessor as ISyncMemoryAccessor).readSync(
            address + offset,
            arrayLength!,
          ));
      let end = buf.indexOf(0);
      if (end === -1) end = arrayLength!;
      return new TextDecoder().decode(buf.subarray(0, end));
    } else {
      const elementSize = sizeof(arrayElementType);
      const buf = await ('read' in accessor
        ? (accessor as IMemoryAccessor).read(
            address + offset,
            elementSize * arrayLength!,
          )
        : (accessor as ISyncMemoryAccessor).readSync(
            address + offset,
            elementSize * arrayLength!,
          ));
      const TypedArray: any = getTypedArrayConstructor(arrayElementType);
      return new TypedArray(buf.buffer, buf.byteOffset, arrayLength);
    }
  }

  switch (normType) {
    case 'i8':
      return await ('readInt8' in accessor
        ? (accessor as IMemoryAccessor).readInt8(address, offset)
        : (accessor as ISyncMemoryAccessor).readInt8Sync(address, offset));
    case 'u8':
      return await ('readUInt8' in accessor
        ? (accessor as IMemoryAccessor).readUInt8(address, offset)
        : (accessor as ISyncMemoryAccessor).readUInt8Sync(address, offset));
    case 'i16':
      return await ('readInt16' in accessor
        ? (accessor as IMemoryAccessor).readInt16(address, offset)
        : (accessor as ISyncMemoryAccessor).readInt16Sync(address, offset));
    case 'u16':
      return await ('readUInt16' in accessor
        ? (accessor as IMemoryAccessor).readUInt16(address, offset)
        : (accessor as ISyncMemoryAccessor).readUInt16Sync(address, offset));
    case 'i32':
      return await ('readInt32' in accessor
        ? (accessor as IMemoryAccessor).readInt32(address, offset)
        : (accessor as ISyncMemoryAccessor).readInt32Sync(address, offset));
    case 'u32':
      return await ('readUInt32' in accessor
        ? (accessor as IMemoryAccessor).readUInt32(address, offset)
        : (accessor as ISyncMemoryAccessor).readUInt32Sync(address, offset));
    case 'i64':
      return await ('readInt64' in accessor
        ? (accessor as IMemoryAccessor).readInt64(address, offset)
        : (accessor as ISyncMemoryAccessor).readInt64Sync(address, offset));
    case 'u64':
      return await ('readUInt64' in accessor
        ? (accessor as IMemoryAccessor).readUInt64(address, offset)
        : (accessor as ISyncMemoryAccessor).readUInt64Sync(address, offset));
    case 'f32':
      return await ('readFloat' in accessor
        ? (accessor as IMemoryAccessor).readFloat(address, offset)
        : (accessor as ISyncMemoryAccessor).readFloatSync(address, offset));
    case 'f64':
      return await ('readDouble' in accessor
        ? (accessor as IMemoryAccessor).readDouble(address, offset)
        : (accessor as ISyncMemoryAccessor).readDoubleSync(address, offset));
    case 'ptr':
      return await ('readPointer' in accessor
        ? (accessor as IMemoryAccessor).readPointer(address, offset)
        : (accessor as ISyncMemoryAccessor).readPointerSync(address, offset));
    default:
      throw new Error(`Unsupported struct field type for reading: ${type}`);
  }
}

export async function writeFieldAsync(
  instance: any,
  field: ComputedStructField,
  value: any,
): Promise<void> {
  const { type, offset, isArray, arrayLength, arrayElementType } = field;
  const address = Number(instance.address);
  const accessor = instance._accessor;

  if (typeof type === 'function' && 'isStructClass' in type) {
    const AsyncClass = getCompiledAsyncClass((type as any).schema);
    const nested = new AsyncClass(address + offset, accessor);
    for (const [k, v] of Object.entries(value)) {
      await nested.set(k, v);
    }
    return;
  }
  if (typeof type === 'object' && type !== null && !Array.isArray(type)) {
    const AsyncClass = getCompiledAsyncClass(type as any);
    const nested = new AsyncClass(address + offset, accessor);
    for (const [k, v] of Object.entries(value)) {
      await nested.set(k, v);
    }
    return;
  }

  const normType = normalizeType(type as any);

  if (isArray) {
    const normElemType = normalizeType(arrayElementType as any);
    if (normElemType === 'i8' || normElemType === 'u8') {
      const encoded = new TextEncoder().encode(String(value));
      const buf = Buffer.alloc(arrayLength!);
      buf.set(encoded.subarray(0, arrayLength!));
      if ('write' in accessor) {
        await (accessor as IMemoryAccessor).write(address + offset, buf);
      } else {
        (accessor as ISyncMemoryAccessor).writeSync(address + offset, buf);
      }
      return;
    } else {
      const TypedArray: any = getTypedArrayConstructor(arrayElementType);
      let sourceArray: any;
      if (Array.isArray(value) || ArrayBuffer.isView(value)) {
        sourceArray = new TypedArray(value);
      } else {
        sourceArray = new TypedArray(arrayLength!);
        for (let i = 0; i < Math.min(arrayLength!, value.length || 0); i++) {
          sourceArray[i] = value[i];
        }
      }
      const buf = Buffer.from(
        sourceArray.buffer,
        sourceArray.byteOffset,
        sourceArray.byteLength,
      );
      if ('write' in accessor) {
        await (accessor as IMemoryAccessor).write(address + offset, buf);
      } else {
        (accessor as ISyncMemoryAccessor).writeSync(address + offset, buf);
      }
      return;
    }
  }

  // Resolve pointers to address number
  let valToWrite = value;
  if (normType === 'ptr') {
    if (typeof value === 'object' && value !== null && 'address' in value) {
      valToWrite = Number(value.address);
    } else {
      valToWrite = Number(value);
    }
  }

  switch (normType) {
    case 'i8':
      if ('writeInt8' in accessor)
        await (accessor as IMemoryAccessor).writeInt8(
          address,
          Number(valToWrite),
          offset,
        );
      else
        (accessor as ISyncMemoryAccessor).writeInt8Sync(
          address,
          Number(valToWrite),
          offset,
        );
      break;
    case 'u8':
      if ('writeUInt8' in accessor)
        await (accessor as IMemoryAccessor).writeUInt8(
          address,
          Number(valToWrite),
          offset,
        );
      else
        (accessor as ISyncMemoryAccessor).writeUInt8Sync(
          address,
          Number(valToWrite),
          offset,
        );
      break;
    case 'i16':
      if ('writeInt16' in accessor)
        await (accessor as IMemoryAccessor).writeInt16(
          address,
          Number(valToWrite),
          offset,
        );
      else
        (accessor as ISyncMemoryAccessor).writeInt16Sync(
          address,
          Number(valToWrite),
          offset,
        );
      break;
    case 'u16':
      if ('writeUInt16' in accessor)
        await (accessor as IMemoryAccessor).writeUInt16(
          address,
          Number(valToWrite),
          offset,
        );
      else
        (accessor as ISyncMemoryAccessor).writeUInt16Sync(
          address,
          Number(valToWrite),
          offset,
        );
      break;
    case 'i32':
      if ('writeInt32' in accessor)
        await (accessor as IMemoryAccessor).writeInt32(
          address,
          Number(valToWrite),
          offset,
        );
      else
        (accessor as ISyncMemoryAccessor).writeInt32Sync(
          address,
          Number(valToWrite),
          offset,
        );
      break;
    case 'u32':
      if ('writeUInt32' in accessor)
        await (accessor as IMemoryAccessor).writeUInt32(
          address,
          Number(valToWrite),
          offset,
        );
      else
        (accessor as ISyncMemoryAccessor).writeUInt32Sync(
          address,
          Number(valToWrite),
          offset,
        );
      break;
    case 'i64':
      if ('writeInt64' in accessor)
        await (accessor as IMemoryAccessor).writeInt64(
          address,
          toBigIntFieldValue(valToWrite),
          offset,
        );
      else
        (accessor as ISyncMemoryAccessor).writeInt64Sync(
          address,
          toBigIntFieldValue(valToWrite),
          offset,
        );
      break;
    case 'u64':
      if ('writeUInt64' in accessor)
        await (accessor as IMemoryAccessor).writeUInt64(
          address,
          toBigIntFieldValue(valToWrite),
          offset,
        );
      else
        (accessor as ISyncMemoryAccessor).writeUInt64Sync(
          address,
          toBigIntFieldValue(valToWrite),
          offset,
        );
      break;
    case 'f32':
      if ('writeFloat' in accessor)
        await (accessor as IMemoryAccessor).writeFloat(
          address,
          Number(valToWrite),
          offset,
        );
      else
        (accessor as ISyncMemoryAccessor).writeFloatSync(
          address,
          Number(valToWrite),
          offset,
        );
      break;
    case 'f64':
      if ('writeDouble' in accessor)
        await (accessor as IMemoryAccessor).writeDouble(
          address,
          Number(valToWrite),
          offset,
        );
      else
        (accessor as ISyncMemoryAccessor).writeDoubleSync(
          address,
          Number(valToWrite),
          offset,
        );
      break;
    case 'ptr':
      if ('writePointer' in accessor)
        await (accessor as IMemoryAccessor).writePointer(
          address,
          valToWrite,
          offset,
        );
      else
        (accessor as ISyncMemoryAccessor).writePointerSync(
          address,
          valToWrite,
          offset,
        );
      break;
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
    // Nested inline struct/union schema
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

  if (isArray) {
    return `${typeStr} ${key}[${arrayLen}];`;
  } else {
    return `${typeStr} ${key};`;
  }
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
