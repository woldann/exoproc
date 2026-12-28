import { expect, test, describe } from 'bun:test';
import * as Native from 'bun-winapi';
import {
  Kernel32Impl,
  MemoryProtection,
  MemoryState,
  isModuleLoadedInProcess,
  resolveAddress,
  verifyCoreModules,
} from 'bun-xffi';
import {
  HostAccessor,
  ProcessCacheAccessor,
  createAccessor,
} from 'exoproc-accessors';
import { getGlobalDummyProcess } from 'exoproc-dummy';

// Consolidated cross-process suite over a single IndirectNThreadHostAccessor
// session (covers hijacked calls, alloc/write/read, protect branching,
// module helpers, ProcessCacheAccessor, JIT pattern scan, allocNear, and
// clean top-down deinit restoration).
describe('IndirectNThreadHostAccessor (indirect chain over NThread hijacking)', () => {
  test('exercises calls, alloc/rw, protect, module checks, cache, scan, and allocNear in one session', async () => {
    const proc = getGlobalDummyProcess();
    const memory = await createAccessor(proc.pid, {
      hostOptions: { timeoutMs: 20000 },
    });

    try {
      // 1. Remote call executes on the hijacked thread itself.
      const remoteTid = await memory.call(Kernel32Impl.GetCurrentThreadId);
      expect(
        Native.Thread.getThreads(proc.pid).some((t) => t.tid === remoteTid),
      ).toBe(true);

      // 2. Indirect alloc/write/read round-trip.
      const addr = await memory.alloc(64);
      expect(Number(resolveAddress(addr))).toBeGreaterThan(0);
      const data = Buffer.from('nthread-backed indirect chain!');
      await memory.write(addr, data);
      const back = await memory.read(addr, data.byteLength);
      expect(back.toString()).toBe(data.toString());
      await memory.free(addr);

      // 3. protect() branches between malloc bookkeeping and real VirtualProtect.
      const mallocSize = 512;
      const mallocAddr = await memory.alloc(mallocSize);
      await expect(
        memory.protect(mallocAddr, mallocSize, MemoryProtection.READONLY),
      ).rejects.toThrow();
      expect(
        await memory.protect(
          mallocAddr,
          mallocSize,
          MemoryProtection.READWRITE,
        ),
      ).toBe(MemoryProtection.READWRITE);
      await memory.free(mallocAddr);

      const execAddr = await memory.alloc(
        mallocSize,
        null,
        MemoryProtection.EXECUTE_READWRITE,
      );
      expect(
        await memory.protect(execAddr, mallocSize, MemoryProtection.READONLY),
      ).toBe(MemoryProtection.EXECUTE_READWRITE);
      await memory.free(execAddr);

      // 4. Module loading helpers (including bogus address check).
      const hKernel32 = BigInt(
        Kernel32Impl.GetModuleHandleA(Buffer.from('kernel32.dll\0')),
      );
      const hNtdll = BigInt(
        Kernel32Impl.GetModuleHandleA(Buffer.from('ntdll.dll\0')),
      );
      expect(await isModuleLoadedInProcess(memory, hKernel32)).toBe(true);
      expect(await isModuleLoadedInProcess(memory, hNtdll)).toBe(true);
      expect(await isModuleLoadedInProcess(memory, 0x123456780000n)).toBe(
        false,
      );
      const coreStatus = await verifyCoreModules(memory);
      expect(coreStatus.ntdll).toBe(true);
      expect(coreStatus.kernel32).toBe(true);
      expect(coreStatus.kernelbase).toBe(true);
      expect(coreStatus.msvcrt).toBe(true);

      // 5. ProcessCacheAccessor metadata & caching.
      const cacheHost = new HostAccessor(memory);
      const cacheAccessor = new ProcessCacheAccessor(memory, cacheHost);
      cacheHost.backend = cacheAccessor;
      const is64 = await cacheAccessor.getIs64Bit();
      expect(typeof is64).toBe('boolean');
      const processName = await cacheAccessor.getProcessName();
      expect(processName.toLowerCase()).toContain('ping');
      const coreModules = await cacheAccessor.getCoreModules();
      expect(coreModules.ntdll).toBe(true);
      expect(coreModules.kernel32).toBe(true);
      expect(coreModules.msvcrt).toBe(true);
      expect(await cacheAccessor.getIs64Bit()).toBe(is64);
      expect(await cacheAccessor.getProcessName()).toBe(processName);
      expect(await cacheAccessor.getCoreModules()).toEqual(coreModules);

      // 6. Remote JIT pattern scanning (short + memmem fallback).
      const scanSize = 100;
      const scanAddr = await memory.alloc(scanSize);
      const patternBytes = Buffer.from([
        0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc, 0xde, 0xf0, 0x11,
      ]);
      await memory.write(resolveAddress(scanAddr) + 20, patternBytes);
      for (const pat of [
        '12 34 56',
        '12 34 56 78 9A',
        '12 34 56 78 9A BC DE F0 11',
      ]) {
        const hits: bigint[] = [];
        for await (const val of memory.scan(scanAddr, scanSize, pat)) {
          hits.push(BigInt(resolveAddress(val)));
        }
        expect(hits).toEqual([BigInt(resolveAddress(scanAddr)) + 20n]);
      }
      await memory.free(scanAddr);

      // 7. allocNear finds executable space near an anchor.
      const anchor = await memory.alloc(
        0x1000,
        null,
        MemoryProtection.EXECUTE_READWRITE,
      );
      const anchorAddr = BigInt(resolveAddress(anchor));
      const near = await memory.allocNear(anchor, 64, {
        protection: MemoryProtection.EXECUTE_READWRITE,
      });
      const nearAddr = BigInt(resolveAddress(near));
      const dist =
        nearAddr > anchorAddr ? nearAddr - anchorAddr : anchorAddr - nearAddr;
      expect(dist <= 0x7fff0000n).toBe(true);
      expect((await memory.query(near)).State).toBe(MemoryState.COMMIT);
      await memory.free(near);
      await memory.free(anchor);
    } finally {
      await memory.deinit();
    }
  }, 120000);

  test('deinit restores hijacked thread and avoids re-hijack during middleware teardown', async () => {
    const proc = getGlobalDummyProcess();
    const memory = await createAccessor(proc.pid, {
      hostOptions: { timeoutMs: 20000 },
    });

    const nt = (memory as any).nthread;
    const tid = nt.tid;
    const spinStubAddr = BigInt(nt.stubs.spinStub!.address);

    const addr = await memory.alloc(32);
    await memory.write(addr, Buffer.from('deinit teardown test'));
    await memory.free(addr);

    await memory.deinit();

    const thread = Native.Thread.open(tid);
    thread.suspend();
    thread.context.fetch();
    const finalRip = thread.context.Rip;
    thread.resume();
    thread.close();

    expect(finalRip !== spinStubAddr).toBe(true);
  }, 30000);
});
