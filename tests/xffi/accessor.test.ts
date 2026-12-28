import { expect, test, describe } from 'bun:test';
import { ptr as bunPtr } from 'bun:ffi';
import {
  localMemoryAccessor,
  localCallableMemoryAccessor,
  AbstractMemoryAccessor,
  AbstractCallableMemoryAccessor,
  RemoteProcessMemoryAccessor,
  resolveAddress,
  readString,
  Struct,
  struct,
  NativePointer,
  cimport,
  cmachinecode,
  CType,
  type AddressLike,
  type IStructArena,
} from '../../packages/xffi/src/index';
import { getGlobalDummyProcess } from 'exoproc-dummy';
describe('xffi > MemoryAccessor and Custom Accessors', () => {
  test('should support allocating and freeing memory using localMemoryAccessor', async () => {
    const addr = await localMemoryAccessor.alloc(16);
    expect(addr).toBeGreaterThan(0);

    // Write some data and read it back
    await localMemoryAccessor.writeInt32(addr, 123456);
    expect(await localMemoryAccessor.readInt32(addr)).toBe(123456);

    await localMemoryAccessor.free(addr);
  });

  test('should route remote process operations through a real process', async () => {
    if (process.platform !== 'win32') return;

    const tp = getGlobalDummyProcess();

    const remote = new RemoteProcessMemoryAccessor(tp.pid, {
      handle: tp.handle,
      closeHandle: false,
    });

    // Test Struct over remote-read Buffer
    const PointStruct = struct({ x: 'i32', y: 'i32' });
    const remoteAddr = await remote.alloc(PointStruct.size);
    const point = new PointStruct({ x: 100, y: 200 });
    await remote.write(remoteAddr, point.toBuffer());

    const readBack = new PointStruct(
      await remote.read(remoteAddr, PointStruct.size),
    );
    expect(readBack.x).toBe(100);
    expect(readBack.y).toBe(200);

    // Cleanup
    await remote.free(remoteAddr);
    remote.close();
  });

  test('should support protect and query (Windows only)', async () => {
    if (process.platform !== 'win32') return;

    // Drive protect/query against a *real* dedicated page in a remote process
    // rather than `localMemoryAccessor.alloc(4096)`. A non-executable local
    // allocation with no fixed address returns CRT `malloc()`'d heap memory,
    // and `malloc()`'d pointers are not page-aligned. Calling VirtualProtect
    // on one toggles the protection of the entire heap *page* it happens to
    // sit on -- a page shared with adjacent CRT allocations and metadata -- to
    // READONLY and back, and then `free()`s it. That corrupts the local heap.
    // `VirtualAllocEx` hands back a dedicated, page-aligned region, so
    // protect/query/free touch nothing but that page.
    const tp = getGlobalDummyProcess();

    const remote = new RemoteProcessMemoryAccessor(tp.pid, {
      handle: tp.handle,
      closeHandle: false,
    });

    const addr = await remote.alloc(4096); // VirtualAllocEx -> PAGE_READWRITE page

    // VirtualProtectEx to PAGE_READONLY (2); returns the old protection.
    const oldProtect = await remote.protect(addr, 4096, 2);
    expect(oldProtect).toBeGreaterThan(0);

    const info = await remote.query(addr);
    expect(info).not.toBeNull();
    expect(info.Protect).toBe(2);

    // Restore protection and free the region.
    await remote.protect(addr, 4096, oldProtect);
    await remote.free(addr);

    remote.close();
  });

  test('should allocate structs from a custom IStructArena and revoke on dispose', () => {
    const backing = Buffer.alloc(128);
    const freed: number[] = [];
    let revoked = false;
    const BASE_REMOTE_ADDR = 0x90000000;

    const mockArena: IStructArena = {
      alloc(size: number) {
        const slice = backing.subarray(0, size);
        slice.fill(0);
        return {
          address: BASE_REMOTE_ADDR,
          view: new DataView(slice.buffer, slice.byteOffset, slice.byteLength),
          buffer: slice,
          arena: mockArena,
          isRevoked: () => revoked,
        };
      },
      free(address: AddressLike) {
        revoked = true;
        freed.push(Number(resolveAddress(address)));
      },
    };

    const POINT_SCHEMA = { x: 'i32', y: 'i32' } as const;
    const s = new Struct(POINT_SCHEMA, mockArena);
    expect(s._arena).toBe(mockArena);
    expect(s.toNumber()).toBe(BASE_REMOTE_ADDR);

    s.x = 8899;
    s.y = 1122;
    expect(backing.readInt32LE(0)).toBe(8899);
    expect(backing.readInt32LE(4)).toBe(1122);
    expect(s.x).toBe(8899);
    expect(s.y).toBe(1122);

    s.dispose();
    expect(freed).toEqual([BASE_REMOTE_ADDR]);
    expect(() => s.x).toThrow('freed or revoked');
  });

  test('should resolve addresses for TypedArrays and CStrings using AddressLike', () => {
    const array = new Uint8Array([42, 43, 44]);
    const arrayAddr = Number(bunPtr(array));

    // Resolve a TypedArray address
    expect(resolveAddress(array)).toBe(arrayAddr);

    // Resolve via NativePointer constructor using TypedArray
    const np = new NativePointer(array);
    expect(np.toNumber()).toBe(arrayAddr);
  });

  test('should wrap a buffer read from an async memory accessor with synchronous Struct access', async () => {
    const virtualAsyncMemory = new Map<number, number>();

    class MockAsyncMemoryAccessor extends AbstractMemoryAccessor {
      async read(
        address: AddressLike,
        size: number,
        offset = 0,
      ): Promise<Buffer> {
        const addr = Number(resolveAddress(address)) + offset;
        const buf = Buffer.alloc(size);
        for (let i = 0; i < size; i++) {
          buf.writeUInt8(virtualAsyncMemory.get(addr + i) || 0, i);
        }
        return buf;
      }

      async write(
        address: AddressLike,
        data: Buffer | Uint8Array,
        offset = 0,
      ): Promise<number> {
        const addr = Number(resolveAddress(address)) + offset;
        for (let i = 0; i < data.byteLength; i++) {
          virtualAsyncMemory.set(addr + i, data[i]!);
        }
        return data.byteLength;
      }

      async alloc(_size: number): Promise<AddressLike> {
        return 0xa0001000;
      }

      async free(_address: AddressLike): Promise<boolean> {
        return true;
      }

      async protect(
        _address: AddressLike,
        _size: number,
        _newProtect: number,
      ): Promise<number> {
        return 4;
      }

      async query(_address: AddressLike): Promise<any> {
        return null;
      }

      async machineCode(): Promise<never> {
        throw new Error('machineCode not implemented in this mock');
      }

      // eslint-disable-next-line require-yield
      async *scan(): AsyncGenerator<never> {
        throw new Error('scan not implemented in this mock');
      }
    }

    const asyncAccessor = new MockAsyncMemoryAccessor(-1);
    const Player = struct({
      id: 'i32',
      health: 'i32',
      mana: 'i32',
    } as const);

    const addr = await asyncAccessor.alloc(Player.size);
    const initial = new Player({ id: 1337, health: 100, mana: 200 });
    await asyncAccessor.write(addr, initial.toBuffer());

    const player = new Player(await asyncAccessor.read(addr, Player.size));
    expect(player.id).toBe(1337);
    expect(player.health).toBe(100);
    expect(player.mana).toBe(200);
    expect(player.toJSON()).toEqual({ id: 1337, health: 100, mana: 200 });
    expect(player.toString()).toContain(
      'Struct { id: 1337, health: 100, mana: 200 } at 0x',
    );
    expect(player.toString()).toContain('(12 bytes)');
  });

  test('should seamlessly support NativePointer async string reading', async () => {
    const virtualAsyncMemory = new Map<number, number>();

    // Seed ANSI string "Hello" at 0xA0002000
    virtualAsyncMemory.set(0xa0002000, 72);
    virtualAsyncMemory.set(0xa0002001, 101);
    virtualAsyncMemory.set(0xa0002002, 108);
    virtualAsyncMemory.set(0xa0002003, 108);
    virtualAsyncMemory.set(0xa0002004, 111);
    virtualAsyncMemory.set(0xa0002005, 0);

    // Seed Wide string "World" at 0xA0003000
    const wideStr = Buffer.from('World', 'utf16le');
    for (let i = 0; i < wideStr.length; i++) {
      virtualAsyncMemory.set(0xa0003000 + i, wideStr[i]!);
    }
    virtualAsyncMemory.set(0xa0003000 + wideStr.length, 0);
    virtualAsyncMemory.set(0xa0003000 + wideStr.length + 1, 0);

    class MockAsyncMemoryAccessor extends AbstractMemoryAccessor {
      async read(
        address: AddressLike,
        size: number,
        offset = 0,
      ): Promise<Buffer> {
        const addr = Number(resolveAddress(address)) + offset;
        const buf = Buffer.alloc(size);
        for (let i = 0; i < size; i++) {
          buf.writeUInt8(virtualAsyncMemory.get(addr + i) || 0, i);
        }
        return buf;
      }

      async write(): Promise<never> {
        throw new Error('write not implemented in this mock');
      }

      async alloc(): Promise<never> {
        throw new Error('alloc not implemented in this mock');
      }

      async free(): Promise<never> {
        throw new Error('free not implemented in this mock');
      }

      async protect(): Promise<never> {
        throw new Error('protect not implemented in this mock');
      }

      async query(): Promise<never> {
        throw new Error('query not implemented in this mock');
      }

      async machineCode(): Promise<never> {
        throw new Error('machineCode not implemented in this mock');
      }

      // eslint-disable-next-line require-yield
      async *scan(): AsyncGenerator<never> {
        throw new Error('scan not implemented in this mock');
      }
    }

    const asyncAccessor = new MockAsyncMemoryAccessor(-1);

    // Verify reading via accessor using NativePointer as AddressLike
    const ptr = new NativePointer(0xa0002000);
    const val = await asyncAccessor.readUInt8(ptr);
    expect(val).toBe(72); // 'H'

    expect(await readString(ptr, { accessor: asyncAccessor })).toBe('Hello');

    const ptrWorld = new NativePointer(0xa0003000);
    expect(
      await readString(ptrWorld, {
        encoding: 'utf16le',
        accessor: asyncAccessor,
      }),
    ).toBe('World');
  });

  test('should support asynchronous function execution via callable memory accessors', async () => {
    // Import standard libc strlen to get a real function pointer
    const libc = cimport({
      strlen: {
        args: [CType.cstring],
        returns: CType.u64,
      },
    });

    const strlen = libc.symbols.strlen;
    expect(strlen.address).not.toBe(0);

    // 1. Verify localCallableMemoryAccessor implements ICallableMemoryAccessor
    const valAsync = await localCallableMemoryAccessor.call(
      strlen,
      'Hello World!',
    );
    expect(valAsync).toBe(12n);

    // 2. Verify another string call
    const valExplicit = await localCallableMemoryAccessor.call(
      strlen,
      'Merhaba',
    );
    expect(valExplicit).toBe(7n);

    libc.close();
  });

  test('should support implementing custom callable memory accessors', async () => {
    class CustomAsyncCallableAccessor extends AbstractCallableMemoryAccessor {
      async read() {
        return Buffer.alloc(0);
      }
      async write() {
        return 0;
      }
      async alloc() {
        return 0;
      }
      async free() {
        return true;
      }
      async protect() {
        return 0;
      }
      async query(): Promise<never> {
        throw new Error('query failed');
      }
      async machineCode(): Promise<never> {
        throw new Error('machineCode not implemented in this mock');
      }
      // eslint-disable-next-line require-yield
      async *scan(): AsyncGenerator<never> {
        throw new Error('scan not implemented in this mock');
      }

      async call(func: any, ...args: any[]) {
        return `async-called-${Number(func)}-with-${args.join(',')}`;
      }
    }

    const asyncAccessor = new CustomAsyncCallableAccessor(-1);
    expect('readSync' in asyncAccessor).toBe(false);

    const resAsync = await asyncAccessor.call(0x2000, 'arg2', 99);
    expect(resAsync).toBe('async-called-8192-with-arg2,99');
  });

  test('should support scan on local memory using localMemoryAccessor', async () => {
    const size = 100;
    const addr = await localMemoryAccessor.alloc(size);
    expect(addr).toBeGreaterThan(0);

    const patternBytes = Buffer.from([0x12, 0x34, 0x56, 0x78, 0x9a]);
    await localMemoryAccessor.write(resolveAddress(addr) + 20, patternBytes);

    const resultsAsync: bigint[] = [];
    for await (const val of localMemoryAccessor.scan(
      addr,
      size,
      '12 34 56 78 9A',
    )) {
      resultsAsync.push(BigInt(resolveAddress(val)));
    }
    expect(resultsAsync).toHaveLength(1);
    expect(resultsAsync[0]).toBe(BigInt(resolveAddress(addr)) + 20n);

    await localMemoryAccessor.free(addr);
  });

  test('should support running machineCode via cmachinecode + accessor.call', async () => {
    const sc = cmachinecode({
      source: 'return arg0 + arg1;',
      returns: 'i32',
      args: ['i32', 'i32'],
    });

    const resultAsync = await localCallableMemoryAccessor.call(sc, 40, 2);
    expect(resultAsync).toBe(42);
  });

  test('should support machineCode allocation and calling via accessor.call with automatic machineCode resolution', async () => {
    const localSc = cmachinecode({
      source: 'return arg0 * arg1;',
      returns: 'i32',
      args: ['i32', 'i32'],
    });

    // 1. Allocate machineCode and get remote address
    const remoteAddr = await localCallableMemoryAccessor.machineCode(localSc);
    expect(remoteAddr).not.toBe(0);

    // 2. Clone machineCode for the remote address
    const remoteSc = localSc.cloneForAddress(remoteAddr);
    expect(remoteSc.ptr).toBeDefined();

    // 3. Call via remoteSc.call(accessor, arg1, arg2)
    const valCall = await remoteSc.call(localCallableMemoryAccessor, 6, 7);
    expect(valCall).toBe(42);

    // 4. Call via accessor.call(localSc, arg1, arg2) — auto-allocates and clones
    const valAccessorCall = await localCallableMemoryAccessor.call(
      localSc,
      6,
      7,
    );
    expect(valAccessorCall).toBe(42);
  });
});
