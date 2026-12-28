import { expect, test, describe } from 'bun:test';
import {
  localCallableMemoryAccessor,
  type ICallableMemoryAccessor,
  type CFunction,
  type CCallResult,
} from '../../packages/xffi/src/index.js';
import { resolveAddress } from '../../packages/xffi/src/ffi.js';
import {
  MemsetWriteAccessor,
  HostAccessor,
} from '../../packages/accessors/src/index.js';

describe('accessors > MemsetWriteAccessor', () => {
  test('should decompose and optimize write operations using memset runs', async () => {
    const calls: { address: number; value: number; count: number }[] = [];

    // Create a spy accessor wrapping localCallableMemoryAccessor
    const spyBackend = new Proxy<ICallableMemoryAccessor>(
      localCallableMemoryAccessor,
      {
        get(target, prop, receiver) {
          if (prop === 'call') {
            return async (
              func: CFunction,
              ...args: any[]
            ): Promise<CCallResult> => {
              // Record only the memset calls (3 arguments: targetAddr, runValue, runCount)
              if (
                args.length === 3 &&
                typeof args[1] === 'number' &&
                typeof args[2] === 'number'
              ) {
                calls.push({
                  address: Number(args[0]),
                  value: Number(args[1]),
                  count: Number(args[2]),
                });
              }
              return target.call(func, ...args);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      },
    );

    const host = new HostAccessor(spyBackend);
    const accessor = new MemsetWriteAccessor(spyBackend, host);
    host.backend = accessor;

    const buf = Buffer.alloc(10);
    const bufAddress = Number(resolveAddress(buf));

    // Test pattern: 5 ones, 1 two, 4 threes
    const testData = Buffer.from([1, 1, 1, 1, 1, 2, 3, 3, 3, 3]);

    const written = await accessor.write(bufAddress, testData);
    expect(written).toBe(10);

    // Verify buffer content was written correctly via memset
    expect(Array.from(buf)).toEqual([1, 1, 1, 1, 1, 2, 3, 3, 3, 3]);

    // Verify that memset calls were optimized into exactly 3 calls with combined counts!
    expect(calls.length).toBe(3);

    expect(calls[0]).toEqual({
      address: bufAddress,
      value: 1,
      count: 5,
    });

    expect(calls[1]).toEqual({
      address: bufAddress + 5,
      value: 2,
      count: 1,
    });

    expect(calls[2]).toEqual({
      address: bufAddress + 6,
      value: 3,
      count: 4,
    });
  });
});
