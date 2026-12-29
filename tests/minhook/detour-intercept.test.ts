import { describe, expect, test } from 'bun:test';
import { MinHook } from 'bun-minhook';
import { getThunkRegistry, installCallThunk } from 'exoproc-thunks';
import { createAccessor } from 'exoproc-accessors';
import { DetourInterceptManager, InterceptDetourManager } from 'exoproc-hooks';
import {
  cmachinecode,
  createCFunction,
  Kernel32Impl,
  RemoteCallableMemoryAccessor,
  resolveAddress,
} from 'bun-xffi';
import { DummyProcess, getGlobalDummyProcess } from 'exoproc-dummy';

describe('DetourInterceptManager (nhook-style JS hooks over MinHook + exoproc-thunks NamedPipe)', () => {
  const proc = getGlobalDummyProcess();

  test('lock mode (default): intercepts into JS, reads stack argsPtr lazily via shared accessor, supports 6-arg stack capture, and shares thunks across hooks', async () => {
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
      const sum6Src = cmachinecode({
        source: `return arg0 + arg1 + arg2 + arg3 + arg4 + arg5;`,
        args: ['i32', 'i32', 'i32', 'i32', 'i32', 'i32'],
        returns: 'i32',
      });

      const addMulAddr = BigInt(await mem.machineCode(addMulSrc));
      const subAddr = BigInt(await mem.machineCode(subSrc));
      const sum6Addr = BigInt(await mem.machineCode(sum6Src));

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
      const sum6Fn = createCFunction(
        sum6Addr,
        ['i32', ['i32', 'i32', 'i32', 'i32', 'i32', 'i32']],
        () => {
          throw new Error('remote only');
        },
        'sum6',
      );

      // Baseline before hooking
      expect(Number(await mem.call(addMulFn, 3, 4))).toBe(34);
      expect(Number(await mem.call(subFn, 10, 4))).toBe(6);
      expect(Number(await mem.call(sum6Fn, 1, 2, 3, 4, 5, 6))).toBe(21);

      hooks = new DetourInterceptManager(new MinHook(proc.pid));
      expect(hooks.concurrency).toBe('lock');

      const addMulHook = await hooks.create(mem, addMulFn);
      await addMulHook.enable();
      expect(hooks.memory).not.toBeNull();

      const statsAfterOne = getThunkRegistry(mem).stats();

      const subHook = await hooks.create(mem, subFn);
      await subHook.enable();

      const statsAfterTwo = getThunkRegistry(mem).stats();
      // Only the 2nd per-hook bridge thunk is added — cs_lock, cs_unlock, shared_pipe, io:exact, call:dynamic, and js_dispatch are reused!
      expect(statsAfterTwo.allocated).toBe(statsAfterOne.allocated + 1);

      const sum6Hook = await hooks.create(mem, sum6Fn);
      await sum6Hook.enable();

      let mode: 'mutate' | 'skip' | 'sub' | 'sum6' = 'mutate';
      const seenArgs: bigint[][] = [];
      const seenTids: number[] = [];

      const servePromise = hooks
        .serve(async (hit) => {
          // Single persistent shared accessor across every hit
          expect(hit.memory).toBe(hooks!.memory!);
          // Args stay on target stack at argsPtr until getOriginalArgs reads them lazily
          expect(hit.argsPtr).toBeGreaterThan(0n);
          expect(hit.args.length).toBe(0);

          seenTids.push(hit.threadId);
          const args = await hooks!.getOriginalArgs(hit);
          expect(hit.args).toEqual(args);
          seenArgs.push(args);

          if (mode === 'mutate') {
            // Verify live RPC through the single big accessor inside the hook callback
            const pidFromHit = await (hit.memory as any).call(
              Kernel32Impl.GetCurrentProcessId,
            );
            expect(Number(pidFromHit)).toBe(proc.pid);

            const orig = await hooks!.callOriginal(hit, 5, 7);
            expect(orig).toBe(57n);
            await hooks!.resume(hit, orig + 100n);
            return;
          }
          if (mode === 'skip') {
            await hooks!.resume(hit, 999n);
            return;
          }
          if (mode === 'sum6') {
            const orig = await hooks!.callOriginal(hit, ...args);
            await hooks!.resume(hit, orig + 1000n);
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

      // 3) Second hooked function over the exact same shared pipe + lock
      mode = 'sub';
      const r3 = await mem.call(subFn, 10, 4);
      expect(Number(r3)).toBe(18);
      expect(seenArgs[2]).toEqual([10n, 4n]);

      // 4) 6-argument function (4 reg args + 2 stack args) captured dynamically on target stack
      mode = 'sum6';
      const r4 = await mem.call(sum6Fn, 10, 20, 30, 40, 50, 60);
      expect(Number(r4)).toBe(1210);
      expect(seenArgs[3]).toEqual([10n, 20n, 30n, 40n, 50n, 60n]);

      // Clean close restores original prologues
      await hooks.close();
      await servePromise;
      hooks = undefined;

      expect(Number(await mem.call(addMulFn, 3, 4))).toBe(34);
      expect(Number(await mem.call(subFn, 10, 4))).toBe(6);
      expect(Number(await mem.call(sum6Fn, 1, 2, 3, 4, 5, 6))).toBe(21);
    } finally {
      if (hooks) await hooks.close().catch(() => {});
      await mem.deinit().catch(() => {});
    }
  });

  test('single-thread mode: lock-free fast path over single shared accessor & stack argsPtr', async () => {
    const mem = await createAccessor(proc.pid, {
      hostOptions: { timeoutMs: 20000 },
    });
    let hooks: DetourInterceptManager | undefined;

    try {
      const mulSrc = cmachinecode({
        source: `return arg0 * arg1;`,
        args: ['i32', 'i32'],
        returns: 'i32',
      });
      const mulAddr = BigInt(await mem.machineCode(mulSrc));
      const mulFn = createCFunction(
        mulAddr,
        ['i32', ['i32', 'i32']],
        () => {
          throw new Error('remote only');
        },
        'mul_st',
      );

      hooks = new DetourInterceptManager(new MinHook(proc.pid), {
        concurrency: 'single-thread',
      });
      expect(hooks.concurrency).toBe('single-thread');

      const mulHook = await hooks.create(mem, mulFn);
      await mulHook.enable();

      const seen: bigint[][] = [];
      const servePromise = hooks
        .serve(async (hit) => {
          expect(hit.memory).toBe(hooks!.memory!);
          const args = await hooks!.getOriginalArgs(hit);
          seen.push(args);
          const orig = await hooks!.callOriginal(hit, args[0]!, args[1]!);
          await hooks!.resume(hit, orig + 1n);
        })
        .catch(() => {});

      expect(Number(await mem.call(mulFn, 6, 7))).toBe(43);
      expect(Number(await mem.call(mulFn, 9, 5))).toBe(46);
      expect(seen).toEqual([
        [6n, 7n],
        [9n, 5n],
      ]);

      await hooks.close();
      await servePromise;
      hooks = undefined;

      expect(Number(await mem.call(mulFn, 6, 7))).toBe(42);
    } finally {
      if (hooks) await hooks.close().catch(() => {});
      await mem.deinit().catch(() => {});
    }
  });

  test('lock mode serializes concurrent multi-thread hits cleanly over the single pipe & accessor', async () => {
    const targetProc = new DummyProcess();
    const mem = await createAccessor(targetProc.pid, {
      hostOptions: { timeoutMs: 20000 },
    });
    const rawCaller = new RemoteCallableMemoryAccessor(targetProc.pid);
    let hooks: DetourInterceptManager | undefined;

    try {
      const incSrc = cmachinecode({
        source: `return arg0 + 1;`,
        args: ['i32'],
        returns: 'i32',
      });
      const incAddr = BigInt(await mem.machineCode(incSrc));
      const incFn = createCFunction(
        incAddr,
        ['i32', ['i32']],
        () => {
          throw new Error('remote only');
        },
        'inc_mt',
      );

      // Worker loop calling incFn 5 times on a separate OS thread
      const workerLoopSrc = cmachinecode({
        source: `
          typedef int (*fn_t)(int);
          fn_t fn = (fn_t)arg0;
          int total = 0;
          for (int i = 1; i <= 5; i++) {
            total += fn(i);
          }
          return total;
        `,
        args: ['ptr'],
        returns: 'i32',
      });
      const workerAddr = BigInt(await mem.machineCode(workerLoopSrc));
      const workerFn = createCFunction(
        workerAddr,
        ['i32', ['ptr']],
        () => {
          throw new Error('remote only');
        },
        'worker_loop',
      );

      hooks = new DetourInterceptManager(new MinHook(targetProc.pid), {
        concurrency: 'lock',
      });
      const incHook = await hooks.create(mem, incFn);
      await incHook.enable();

      const tids = new Set<number>();
      let hitCount = 0;
      const servePromise = hooks
        .serve(async (hit) => {
          hitCount++;
          tids.add(hit.threadId);
          expect(hit.memory).toBe(hooks!.memory!);
          const [x] = await hooks!.getOriginalArgs(hit);
          const orig = await hooks!.callOriginal(hit, x!);
          await hooks!.resume(hit, orig * 10n);
        })
        .catch(() => {});

      // Fire 3 concurrent OS threads hitting the exact same hooked function simultaneously
      const [t1, t2, t3] = await Promise.all([
        rawCaller.call(workerFn, incAddr),
        rawCaller.call(workerFn, incAddr),
        mem.call(workerFn, incAddr),
      ]);

      // Each thread calls incFn(1..5): orig = 2,3,4,5,6 -> *10 = 20+30+40+50+60 = 200
      expect(Number(t1)).toBe(200);
      expect(Number(t2)).toBe(200);
      expect(Number(t3)).toBe(200);
      expect(hitCount).toBe(15);
      expect(tids.size).toBeGreaterThanOrEqual(2);

      await hooks.close();
      await servePromise;
      hooks = undefined;
    } finally {
      if (hooks) await hooks.close().catch(() => {});
      rawCaller.close();
      await mem.deinit().catch(() => {});
      await targetProc.stop().catch(() => {});
    }
  }, 20000);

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
      rawCaller.close();
      await mem.deinit().catch(() => {});
      await targetProc.stop().catch(() => {});
    }
  }, 20000);
});
