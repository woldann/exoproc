import { expect, test, describe } from 'bun:test';
import {
  localCallableMemoryAccessor,
  type ICallableMemoryAccessor,
  type CFunction,
  type CCallResult,
} from '../../packages/xffi/src/index.js';
import { resolveAddress } from '../../packages/xffi/src/ffi.js';
import {
  MemcmpReadAccessor,
  HostAccessor,
} from '../../packages/accessors/src/index.js';

describe('accessors > MemcmpReadAccessor', () => {
  test('should resolve memory correctly byte-by-byte using memcmp binary search', async () => {
    let callCount = 0;
    const spyBackend = new Proxy<ICallableMemoryAccessor>(
      localCallableMemoryAccessor,
      {
        get(target, prop, receiver) {
          if (prop === 'call') {
            return async (
              func: CFunction,
              ...args: any[]
            ): Promise<CCallResult> => {
              callCount++;
              return target.call(func, ...args);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      },
    );

    const host = new HostAccessor(spyBackend);
    const accessor = new MemcmpReadAccessor(spyBackend, host);
    host.backend = accessor;

    await host.init();

    const testStr = 'Memcmp!';
    const testBuf = Buffer.from(testStr);
    const testAddr = resolveAddress(testBuf);

    const readResult = await accessor.read(testAddr, testBuf.length);
    // Compare against `testBuf` itself (not just re-deriving the string) so
    // the buffer stays referenced across the many async memcmp round-trips
    // above -- `resolveAddress` resolves to a raw address via bun:ffi's
    // `ptr()`, which does not pin the buffer, so nothing else keeps it alive
    // during the read and the GC is otherwise free to reclaim/move it,
    // corrupting the blind byte-by-byte comparison mid-flight.
    expect(readResult.equals(testBuf)).toBe(true);
    expect(readResult.toString()).toBe(testStr);

    // We resolved 7 bytes. Each byte search takes ~8 comparisons.
    expect(callCount).toBeGreaterThan(0);

    host.close();
  });
});
