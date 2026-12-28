import { expect, test, describe } from 'bun:test';
import { toArrayBuffer } from 'bun:ffi';
import {
  cjitopen,
  cimport,
  sizeof,
  compileStruct,
  Struct,
  struct,
  localStructArena,
  SyncNativeMemory,
  SyncNativePointer,
  MemoryBasicInformation,
} from '../../packages/xffi/src/index.js';

describe('xffi > Struct and Memory Management', () => {
  test('should calculate exact sizeof for Win64/C types', () => {
    // Primitives
    expect(sizeof('i8')).toBe(1);
    expect(sizeof('BYTE')).toBe(1);

    expect(sizeof('i16')).toBe(2);
    expect(sizeof('WORD')).toBe(2);

    expect(sizeof('i32')).toBe(4);
    expect(sizeof('DWORD')).toBe(4);
    expect(sizeof('INT')).toBe(4);

    expect(sizeof('i64')).toBe(8);
    expect(sizeof('SIZE_T')).toBe(8);

    // Pointers
    expect(sizeof('ptr')).toBe(8);
    expect(sizeof('HANDLE')).toBe(8);
    expect(sizeof('cstring')).toBe(8);
  });

  test('should calculate sizeof for StructSchema dynamically', () => {
    const MyStructSchema = {
      id: 'DWORD', // 4 bytes, offset 0
      handle: 'HANDLE', // 8 bytes, offset 8 (due to 8-byte alignment)
      isActive: 'BOOL', // 4 bytes, offset 16
      flags: 'BYTE', // 1 byte, offset 20. Total size: 24 (aligned to 8)
    };

    const size = sizeof(MyStructSchema);
    expect(size).toBe(24);
  });

  test('should calculate correct alignment and size for nested structs', () => {
    const STRUCT_A = {
      x: 'i32',
      y: 'i32',
    }; // size 8, alignment 4

    const STRUCT_B = {
      c: 'i8', // size 1, offset 0
      a: STRUCT_A, // size 8, aligns to STRUCT_A's max alignment (4). Offset 4, size 8.
    }; // Total size: 12 (aligned to 4)

    const sizeA = sizeof(STRUCT_A);
    const sizeB = sizeof(STRUCT_B);

    expect(sizeA).toBe(8);
    expect(sizeB).toBe(12);

    const computedB = compileStruct(STRUCT_B);
    expect(computedB.fields.a.offset).toBe(4);
  });

  test('should support inline fixed-size arrays (string syntax and tuple syntax)', () => {
    const ARRAY_STRUCT_SCHEMA = {
      id: 'i32', // 4 bytes, offset 0
      szExeFile: 'char[260]', // 260 bytes, offset 4
      myNumbers: ['i32', 5], // 20 bytes, offset 264
      flags: 'BYTE', // 1 byte, offset 284
    }; // Total size: 288 (aligned to 4)

    expect(sizeof(ARRAY_STRUCT_SCHEMA)).toBe(288);

    const computed = compileStruct(ARRAY_STRUCT_SCHEMA);
    expect(computed.fields.szExeFile.offset).toBe(4);
    expect(computed.fields.myNumbers.offset).toBe(264);
    expect(computed.fields.flags.offset).toBe(284);

    // Create instance (implicitly allocated)
    const process = new Struct(ARRAY_STRUCT_SCHEMA);

    // Test String array (gets/sets as JS string, null-terminated)
    process.szExeFile = 'notepad.exe';
    expect(process.szExeFile).toBe('notepad.exe');

    // Verify the null termination inside the raw DataView memory
    expect(process._view.getUint8(4 + 11)).toBe(0); // 'notepad.exe' has length 11, so offset 4 + 11 must be 0

    // Test Numeric array (gets/sets zero-copy TypedArray)
    expect(process.myNumbers).toBeInstanceOf(Int32Array);
    expect(process.myNumbers.length).toBe(5);

    process.myNumbers[0] = 100;
    process.myNumbers[4] = 500;
    expect(process.myNumbers[0]).toBe(100);
    expect(process.myNumbers[4]).toBe(500);

    // Mutating TypedArray writes directly to underlying memory (zero-copy)
    expect(process._view.getInt32(264, true)).toBe(100);
    expect(process._view.getInt32(264 + 16, true)).toBe(500);

    // wholesale assignment is also supported
    process.assign({ myNumbers: [11, 22, 33, 44, 55] });
    expect(process.myNumbers[0]).toBe(11);
    expect(process.myNumbers[4]).toBe(55);
  });

  test('should create and manipulate memory with Struct getters and setters', () => {
    const POINT_SCHEMA = {
      x: 'i32', // 4 bytes, offset 0
      y: 'i32', // 4 bytes, offset 4
    } as const;

    const size = sizeof(POINT_SCHEMA);

    // We will allocate a temporary memory buffer using Bun's FFI or libc
    const lib = cimport({
      malloc: { args: ['size_t'], returns: 'ptr' },
      free: { args: ['ptr'], returns: 'void' },
    });

    const ptr = lib.symbols.malloc(size);
    expect(ptr).not.toBe(0);

    // Create a struct view over the allocated memory
    const point = new Struct(POINT_SCHEMA, ptr as number);

    // Test setting values (writes to native memory)
    point.x = 1337;
    point.y = 42;

    // Test getting values (reads from native memory)
    expect(point.x).toBe(1337);
    expect(point.y).toBe(42);

    // Verify the JS instance also behaves as a valid NativePointer
    expect(point.toNumber()).toBe(ptr as number);

    // Cleanup
    lib.symbols.free(ptr);
    lib.close();
  });

  test('should automatically allocate memory if pointer is not provided', () => {
    const POINT_SCHEMA = {
      x: 'i32',
      y: 'i32',
    } as const;

    // No pointer provided, it will allocate JS Buffer implicitly
    const point = new Struct(POINT_SCHEMA);

    expect(point._view.byteLength).toBe(8);
    expect(point._view.buffer).toBeDefined();
    expect(point.address).not.toBe(BigInt(0));

    point.x = 55;
    point.y = 99;

    expect(point.x).toBe(55);
    expect(point.y).toBe(99);

    // Values should directly be accessible in the underlying JS buffer
    expect(point._view.getInt32(0, true)).toBe(55);
    expect(point._view.getInt32(4, true)).toBe(99);
  });

  test('should support NativeMemory hierarchy, expose size, and provide a beautiful toString representation', () => {
    const POINT_SCHEMA = {
      x: 'i32',
      y: 'i32',
    } as const;

    const point = new Struct(POINT_SCHEMA);

    // 1. Check inheritance
    expect(point).toBeInstanceOf(SyncNativeMemory);

    // 2. Check size
    expect(point.size).toBe(8);

    // 3. Test NativeMemory class directly
    const rawMem = new SyncNativeMemory(point.address, 8);
    expect(rawMem.size).toBe(8);
    expect(rawMem.toNumber()).toBe(point.toNumber());

    // 4. Test beautiful custom toString output of the Struct!
    point.x = 123;
    point.y = 456;
    const str = point.toString();
    expect(str).toContain('Struct { x: 123, y: 456 } at 0x');
    expect(str).toContain('(8 bytes)');
  });

  test('should handle negative pseudo-handles like (HANDLE)-1 without breaking precision or sign', () => {
    const lib = cjitopen({
      get_pseudo_1_ptr: {
        args: [],
        returns: 'ptr',
        source: `return (void*)-1;`,
      },
      get_pseudo_1_u64: {
        args: [],
        returns: 'u64',
        source: `return (unsigned long long)-1;`,
      },
      get_pseudo_2_u64: {
        args: [],
        returns: 'u64',
        source: `return (unsigned long long)-2;`,
      },
      get_pseudo_3_u64: {
        args: [],
        returns: 'u64',
        source: `return (unsigned long long)-3;`,
      },
      get_pseudo_4_u64: {
        args: [],
        returns: 'u64',
        source: `return (unsigned long long)-4;`,
      },
      verify_pseudo_1: {
        args: ['u64'],
        returns: 'bool',
        source: `return (void*)arg0 == (void*)-1;`,
      },
      verify_pseudo_2: {
        args: ['u64'],
        returns: 'bool',
        source: `return (void*)arg0 == (void*)-2;`,
      },
      verify_pseudo_3: {
        args: ['u64'],
        returns: 'bool',
        source: `return (void*)arg0 == (void*)-3;`,
      },
      verify_pseudo_4: {
        args: ['u64'],
        returns: 'bool',
        source: `return (void*)arg0 == (void*)-4;`,
      },
    });

    // 1. Test standard 'ptr' return type (Float64 rounding)
    const h1Ptr = lib.symbols.get_pseudo_1_ptr();
    console.log(
      `\n[Pseudo-Handle] Received via 'ptr': ${h1Ptr} (type: ${typeof h1Ptr})`,
    );
    const ptrObj1 = new SyncNativePointer(h1Ptr);
    expect(ptrObj1.toNumber()).toBe(-1);
    expect(ptrObj1.toString()).toBe('0xFFFFFFFFFFFFFFFF');

    // 2. Test exact 'u64' return type (100% precise BigInt from C!)
    const u1 = lib.symbols.get_pseudo_1_u64();
    const u2 = lib.symbols.get_pseudo_2_u64();
    const u3 = lib.symbols.get_pseudo_3_u64();
    const u4 = lib.symbols.get_pseudo_4_u64();

    console.log(
      `[Pseudo-Handle] Received via 'u64' (precise BigInt): u1=${u1}, u2=${u2}, u3=${u3}, u4=${u4}`,
    );

    const ptr1 = new SyncNativePointer(u1);
    const ptr2 = new SyncNativePointer(u2);
    const ptr3 = new SyncNativePointer(u3);
    const ptr4 = new SyncNativePointer(u4);

    // Verify exact 100% precise recovery of -1, -2, -3, -4 directly from C functions!
    expect(ptr1.toNumber()).toBe(-1);
    expect(ptr1.toString()).toBe('0xFFFFFFFFFFFFFFFF');
    expect(lib.symbols.verify_pseudo_1(u1)).toBe(true);

    expect(ptr2.toNumber()).toBe(-2);
    expect(ptr2.toString()).toBe('0xFFFFFFFFFFFFFFFE');
    expect(lib.symbols.verify_pseudo_2(u2)).toBe(true);

    expect(ptr3.toNumber()).toBe(-3);
    expect(ptr3.toString()).toBe('0xFFFFFFFFFFFFFFFD');
    expect(lib.symbols.verify_pseudo_3(u3)).toBe(true);

    expect(ptr4.toNumber()).toBe(-4);
    expect(ptr4.toString()).toBe('0xFFFFFFFFFFFFFFFC');
    expect(lib.symbols.verify_pseudo_4(u4)).toBe(true);

    expect(ptr1.address).toBe(-1 as any);
    expect(ptr1.toNumber()).toBe(-1);
    expect(ptr1.toString()).toContain('0xFFFFFFFFFFFFFFFF');
    expect(lib.symbols.verify_pseudo_1(ptr1)).toBe(true);

    expect(ptr2.address).toBe(-2 as any);
    expect(ptr2.toNumber()).toBe(-2);
    expect(ptr2.toString()).toContain('0xFFFFFFFFFFFFFFFE');
    expect(lib.symbols.verify_pseudo_2(ptr2)).toBe(true);

    expect(ptr3.address).toBe(-3 as any);
    expect(ptr3.toNumber()).toBe(-3);
    expect(ptr3.toString()).toContain('0xFFFFFFFFFFFFFFFD');
    expect(lib.symbols.verify_pseudo_3(ptr3)).toBe(true);

    expect(ptr4.address).toBe(-4 as any);
    expect(ptr4.toNumber()).toBe(-4);
    expect(ptr4.toString()).toContain('0xFFFFFFFFFFFFFFFC');
    expect(lib.symbols.verify_pseudo_4(ptr4)).toBe(true);

    lib.close();
  });

  test('should support static alloc factory method and unified synchronous Struct', () => {
    const SCHEMA = {
      val1: 'i32',
      val2: 'i32',
    } as const;

    const point = Struct.alloc(SCHEMA);
    expect(point).toBeInstanceOf(SyncNativeMemory);
    expect(point.size).toBe(8);
    point.val1 = 12345;
    point.val2 = 67890;
    expect(point.val1).toBe(12345);
    expect(point.val2).toBe(67890);

    const pointWithValues = Struct.alloc(SCHEMA, { val1: 99999, val2: 88888 });
    expect(pointWithValues.val1).toBe(99999);
    expect(pointWithValues.val2).toBe(88888);
    expect(pointWithValues.toJSON()).toEqual({ val1: 99999, val2: 88888 });
  });

  test('should support consolidated MemoryBasicInformation alloc, size, and offsetOf', () => {
    const mbi = MemoryBasicInformation.alloc();
    expect(mbi.size).toBe(48);
    expect(MemoryBasicInformation.size).toBe(48);
    expect(MemoryBasicInformation.offsetOf('RegionSize')).toBe(24);
    mbi.RegionSize = 32768n;
    expect(mbi.RegionSize).toBe(32768n);
  });

  test('should support unified nested struct classes and explicit arena allocation', () => {
    const DeepInner = struct({
      a: 'i32',
      b: 'i32',
    });
    const Inner = struct({
      x: 'i32',
      y: 'i32',
      deep: DeepInner,
    });
    const Outer = struct({
      flag: 'i8',
      inner: Inner,
    });

    const outer = Outer.alloc();
    expect(outer.size).toBe(20);
    outer.assign({
      flag: 12,
      inner: { x: 100, y: 200, deep: { a: 11, b: 22 } },
    });

    expect(outer.flag).toBe(12);
    expect(outer.inner.x).toBe(100);
    expect(outer.inner.y).toBe(200);
    expect(outer.inner.deep.a).toBe(11);
    expect(outer.inner.deep.b).toBe(22);

    outer.inner.x = 300;
    outer.inner.deep.a = 33;
    expect(outer.inner.x).toBe(300);
    expect(outer.inner.deep.a).toBe(33);

    const nativeBuf = toArrayBuffer(outer.address, 0, outer.size);
    const ffiView = new DataView(nativeBuf);

    expect(ffiView.getInt8(0)).toBe(12);
    expect(ffiView.getInt32(4, true)).toBe(300);
    expect(ffiView.getInt32(8, true)).toBe(200);
    expect(ffiView.getInt32(12, true)).toBe(33);
    expect(ffiView.getInt32(16, true)).toBe(22);

    for (let i = 0; i < outer.size; i++) {
      expect(ffiView.getUint8(i)).toBe(outer._view.getUint8(i));
    }

    const elegantInst = new Outer();
    expect(elegantInst.size).toBe(20);
    elegantInst.assign({
      flag: 42,
      inner: { x: 777, y: 888, deep: { a: 77, b: 88 } },
    });
    expect(elegantInst.flag).toBe(42);
    expect(elegantInst.inner.x).toBe(777);
    expect(elegantInst.inner.y).toBe(888);
    expect(elegantInst.inner.deep.a).toBe(77);
    expect(elegantInst.inner.deep.b).toBe(88);

    const withArena = new Outer(localStructArena);
    expect(withArena.size).toBe(20);
    withArena.flag = 55;
    expect(withArena.flag).toBe(55);
  });

  test('should support quick constructor initialization, mass assignment (.assign), and allocArray', () => {
    const DeepInner = struct({
      a: 'i32',
      b: 'i32',
    });
    const Inner = struct({
      x: 'i32',
      y: 'i32',
      deep: DeepInner,
    });
    const Outer = struct({
      flag: 'i8',
      inner: Inner,
    });

    const outer = new Outer({
      flag: 12,
      inner: { x: 100, y: 200, deep: { a: 11, b: 22 } },
    });
    expect(outer.flag).toBe(12);
    expect(outer.inner.x).toBe(100);
    expect(outer.inner.y).toBe(200);
    expect(outer.inner.deep.a).toBe(11);
    expect(outer.inner.deep.b).toBe(22);

    outer.assign({
      flag: 24,
      inner: { x: 300, y: 400, deep: { a: 33, b: 44 } },
    });
    expect(outer.flag).toBe(24);
    expect(outer.inner.x).toBe(300);
    expect(outer.inner.y).toBe(400);
    expect(outer.inner.deep.a).toBe(33);
    expect(outer.inner.deep.b).toBe(44);

    const arr = DeepInner.allocArray(3, [
      { a: 1, b: 2 },
      { a: 3, b: 4 },
      { a: 5, b: 6 },
    ]);
    expect(arr).toHaveLength(3);
    expect(arr[2]!.toJSON()).toEqual({ a: 5, b: 6 });
    expect(arr[1]!.toNumber() - arr[0]!.toNumber()).toBe(DeepInner.size);
  });

  test('should support quick value assignment during .alloc()', () => {
    const DeepInner = struct({
      a: 'i32',
      b: 'i32',
    });
    const Inner = struct({
      x: 'i32',
      y: 'i32',
      deep: DeepInner,
    });
    const Outer = struct({
      flag: 'i8',
      inner: Inner,
    });

    const outer = Outer.alloc({
      flag: 99,
      inner: { x: 111, y: 222, deep: { a: 333, b: 444 } },
    });
    expect(outer.flag).toBe(99);
    expect(outer.inner.x).toBe(111);
    expect(outer.inner.y).toBe(222);
    expect(outer.inner.deep.a).toBe(333);
    expect(outer.inner.deep.b).toBe(444);
  });

  test('should throw an error if an invalid field name is provided during value assignment', () => {
    const Simple = struct({
      x: 'i32',
    });

    expect(() => {
      new Simple({ y: 100 } as any);
    }).toThrow("Field 'y' does not exist in struct schema.");

    const inst = new Simple();
    expect(() => {
      inst.assign({ y: 200 } as any);
    }).toThrow("Field 'y' does not exist in struct schema.");

    expect(() => {
      Simple.alloc({ y: 300 } as any);
    }).toThrow("Field 'y' does not exist in struct schema.");
  });
});
