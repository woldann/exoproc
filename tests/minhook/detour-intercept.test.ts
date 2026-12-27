import { describe, expect, test } from 'bun:test';
import { MinHook } from 'bun-minhook';
import { getThunkRegistry, installCallThunk } from 'exoproc-thunks';
import { createAccessor } from 'exoproc-accessors';
import { DetourInterceptManager, InterceptDetourManager } from 'exoproc-hooks';
import {
  cmachinecode,
  createCFunction,
  RemoteCallableMemoryAccessor,
  resolveAddress,
} from 'bun-xffi';
import { DummyProcess, getGlobalDummyProcess } from 'exoproc-dummy';

describe('DetourInterceptManager (nhook-style JS hooks over MinHook + exoproc-thunks NamedPipe)', () => {
  const proc = getGlobalDummyProcess();

  test('intercepts remote calls into JS, supports callOriginal with mutated args, short-circuit return, and shares thunks across hooks', async () => {
    const mem = await createAccessor(proc.pid, {
      hostOptions: { timeoutMs: 20000 },
    });
    let hooks: DetourInterceptManager | undefined;

    try {
      const addMulSrc = cmachinecode({
        source: `return arg0 * 10 + arg1;`,
        args: ['i32', 'i32'],
        returns: 'i32',
      });
      const subSrc = cmachinecode({
        source: `return arg0 - arg1;`,
        args: ['i32', 'i32'],
        returns: 'i32',
      });

      const addMulAddr = BigInt(await mem.machineCode(addMulSrc));
      const subAddr = BigInt(await mem.machineCode(subSrc));

      const addMulFn = createCFunction(
        addMulAddr,
        ['i32', ['i32', 'i32']],
        () => {
          throw new Error('remote only');
        },
        'add_mul',
      );
      const subFn = createCFunction(
        subAddr,
        ['i32', ['i32', 'i32']],
        () => {
          throw new Error('remote only');
        },
        'sub',
      );

      // Baseline before hooking
      expect(Number(await mem.call(addMulFn, 3, 4))).toBe(34);
      expect(Number(await mem.call(subFn, 10, 4))).toBe(6);

      hooks = new DetourInterceptManager(new MinHook(proc.pid));
      const addMulHook = await hooks.create(mem, addMulFn);
      await addMulHook.enable();

      const statsAfterOne = getThunkRegistry(mem).stats();

      const subHook = await hooks.create(mem, subFn);
      await subHook.enable();

      const statsAfterTwo = getThunkRegistry(mem).stats();
      // Only the 2nd per-hook bridge thunk is added — tls_pipe, io:exact, and call:dynamic are reused!
      expect(statsAfterTwo.allocated).toBe(statsAfterOne.allocated + 1);

      let mode: 'mutate' | 'skip' | 'sub' = 'mutate';
      const seenArgs: bigint[][] = [];
      const seenTids: number[] = [];

      const servePromise = hooks
        .serve(async (hit) => {
          seenTids.push(hit.threadId);
          const args = await hooks!.getOriginalArgs(hit);
          seenArgs.push(args);

          if (mode === 'mutate') {
            const orig = await hooks!.callOriginal(hit, 5, 7);
            expect(orig).toBe(57n);
            await hooks!.resume(hit, orig + 100n);
            return;
          }
          if (mode === 'skip') {
            await hooks!.resume(hit, 999n);
            return;
          }
          const orig = await hooks!.callOriginal(hit, args[0]!, args[1]!);
          await hooks!.resume(hit, orig * 3n);
        })
        .catch(() => {
          // expected when hooks.close() terminates the serve loop
        });

      // 1) Mutate args & call original on the hit thread, then transform return
      mode = 'mutate';
      const r1 = await mem.call(addMulFn, 3, 4);
      expect(Number(r1)).toBe(157);
      expect(seenArgs[0]).toEqual([3n, 4n]);
      expect(seenTids[0]!).toBeGreaterThan(0);

      // 2) Skip original entirely and return custom JS value
      mode = 'skip';
      const r2 = await mem.call(addMulFn, 1, 2);
      expect(Number(r2)).toBe(999);
      expect(seenArgs[1]).toEqual([1n, 2n]);

      // 3) Second hooked function over the exact same shared pipe + TLS handle
      mode = 'sub';
      const r3 = await mem.call(subFn, 10, 4);
      expect(Number(r3)).toBe(18);
      expect(seenArgs[2]).toEqual([10n, 4n]);

      // Clean close restores original prologues
      await hooks.close();
      await servePromise;
      hooks = undefined;

      expect(Number(await mem.call(addMulFn, 3, 4))).toBe(34);
      expect(Number(await mem.call(subFn, 10, 4))).toBe(6);
    } finally {
      if (hooks) await hooks.close().catch(() => {});
      await mem.deinit().catch(() => {});
    }
  });

  test('InterceptDetourManager wraps any InterceptHookManager back into a DetourHook API (round-trip with C detour)', async () => {
    const targetProc = new DummyProcess();
    const mem = await createAccessor(targetProc.pid, {
      hostOptions: { timeoutMs: 20000 },
    });
    // Use RemoteCallableMemoryAccessor + exoproc-thunks packed call dispatcher so
    // arbitrary multi-arg C detours run on a separate thread (no deadlock with
    // the parked hit thread and no 1-arg CreateRemoteThread limitation).
    const rawCaller = new RemoteCallableMemoryAccessor(targetProc.pid);
    const callDisp = await installCallThunk(mem, {
      mode: 'packed',
      signature: { returns: 'i32', args: ['i32', 'i32'] },
    });
    const caller = {
      async call(fn: any, ...args: any[]) {
        // Allocate packed payload via rawCaller (NOT mem, whose thread is parked inside the hook!)
        const buf = Buffer.alloc(24 + 32);
        buf.writeBigUInt64LE(BigInt.asUintN(64, BigInt(fn.ptr)), 0);
        buf.writeBigUInt64LE(BigInt(args.length), 8);
        const addr = BigInt(
          resolveAddress(await rawCaller.alloc(buf.length, null, 0x04)),
        );
        buf.writeBigUInt64LE(addr + 24n, 16);
        for (let i = 0; i < args.length; i++) {
          buf.writeBigUInt64LE(BigInt.asUintN(64, BigInt(args[i])), 24 + i * 8);
        }
        await rawCaller.write(addr, buf);
        try {
          const entry = createCFunction(
            callDisp.address,
            ['i32', ['ptr']],
            () => {
              throw new Error('remote only');
            },
            'packed_detour_call',
          );
          return await rawCaller.call(entry, addr);
        } finally {
          await rawCaller.free(addr, 0, 0x8000);
        }
      },
    } as any;

    const interceptMgr = new DetourInterceptManager(
      new MinHook(targetProc.pid),
    );
    const detourMgr = new InterceptDetourManager(interceptMgr, {
      callAccessor: caller,
    });

    try {
      const targetSc = cmachinecode({
        source: `return arg0 + arg1;`,
        args: ['i32', 'i32'],
        returns: 'i32',
      });
      const detourSc = cmachinecode({
        source: `return arg0 * 100 + arg1;`,
        args: ['i32', 'i32'],
        returns: 'i32',
      });

      const targetAddr = BigInt(await mem.machineCode(targetSc));
      const targetFn = createCFunction(
        targetAddr,
        ['i32', ['i32', 'i32']],
        () => {
          throw new Error('remote only');
        },
        'sum_target',
      );

      expect(Number(await mem.call(targetFn, 3, 4))).toBe(7);

      const hook = await detourMgr.create(mem, targetFn);
      await hook.enable(detourSc);

      expect(Number(await mem.call(targetFn, 3, 4))).toBe(304);

      await hook.disable();
      expect(Number(await mem.call(targetFn, 3, 4))).toBe(7);
    } finally {
      await detourMgr.close().catch(() => {});
      await callDisp.handle.release().catch(() => {});
      await mem.deinit().catch(() => {});
      await targetProc.stop().catch(() => {});
    }
  }, 20000);
});
