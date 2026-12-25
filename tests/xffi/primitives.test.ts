import { expect, test, describe } from 'bun:test';
import {
  CType,
  NativePointer,
  SyncNativePointer,
  cjitopen,
  localMemoryAccessor,
  resolveAddress,
} from '../../packages/xffi/src/index.js';

describe('xffi > resolveAddress', () => {
  test('handles null, undefined, objects, bigint, and numbers', () => {
    expect(resolveAddress(null)).toBe(0);
    expect(resolveAddress(undefined)).toBe(0);

    expect(resolveAddress({ address: 123 })).toBe(123);
    expect(resolveAddress({ address: 0x12345678n })).toBe(0x12345678);

    expect(resolveAddress(123n)).toBe(123);
    expect(resolveAddress(-1n)).toBe(-1);
    expect(resolveAddress(18446744073709551615n)).toBe(-1);
    expect(resolveAddress(18446744073709551614n)).toBe(-2);
    expect(resolveAddress(18446744073709551613n)).toBe(-3);

    expect(resolveAddress(123)).toBe(123);
    expect(resolveAddress(-1)).toBe(-1);
    expect(resolveAddress(-2)).toBe(-2);
    // eslint-disable-next-line @typescript-eslint/no-loss-of-precision
    expect(resolveAddress(18446744073709551615)).toBe(-1);
  });
});

describe('xffi > Pointer Arithmetic', () => {
  test('supports add/sub/chaining on SyncNativePointer and NativePointer', () => {
    for (const Ptr of [SyncNativePointer, NativePointer]) {
      const ptr = new Ptr(0x1000);
      expect(ptr.add(0x40).toNumber()).toBe(0x1040);
      expect(ptr.add(5 * 4).toNumber()).toBe(0x1014);
      expect(ptr.sub(0x10).toNumber()).toBe(0x0ff0);
      expect(ptr.add(0x10).sub(0x10).toNumber()).toBe(0x1000);
      expect(ptr.add(0x100).sub(0x50).add(0x10).toNumber()).toBe(0x10c0);
    }
  });

  test('handles pointer dereferencing math', () => {
    const accessor = localMemoryAccessor;
    const mem1 = accessor.allocSync(8);
    const mem2 = accessor.allocSync(8);
    try {
      const ptr1 = new SyncNativePointer(mem1);
      const ptr2 = new SyncNativePointer(mem2);
      ptr1.add(4).writePointerSync(ptr2.toNumber());
      expect(ptr1.add(4).derefSync().toNumber()).toBe(ptr2.toNumber());
    } finally {
      accessor.freeSync(mem1);
      accessor.freeSync(mem2);
    }
  });
});

describe('xffi > cmachinecode Builder & Compiler', () => {
  test('compiles standard C code and runs it locally', () => {
    const targetLib = cjitopen({
      get_big_secret: {
        args: [CType.i64],
        returns: CType.i64,
        source: `
          unsigned long long secret = 0xAAABBBCCCDDDULL;
          return secret + arg0;
        `,
      },
    });
    try {
      const param = 0x111222333444n;
      expect(targetLib.symbols.get_big_secret(param)).toBe(
        0xaaabbbcccdddn + param,
      );
    } finally {
      targetLib.close();
    }
  });
});
