import { describe, expect, test } from 'bun:test';
import { MinHook } from 'bun-minhook';
import { getThunkRegistry } from 'bun-thunks';
import { createAccessor, DetourInterceptManager } from 'exoproc-accessors';
import { cmachinecode, createCFunction } from 'bun-xffi';
import { getGlobalDummyProcess } from 'exoproc-dummy';

describe('DetourInterceptManager (nhook-style JS hooks over MinHook + bun-thunks NamedPipe)', () => {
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
});
