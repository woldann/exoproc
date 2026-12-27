import { MinHook } from 'bun-minhook';
import {
  cmachinecode,
  createCFunction,
  Kernel32Impl,
  RemoteCallableMemoryAccessor,
  RemoteMemoryAccessor,
  resolveAddress,
  ToolhelpSnapshotFlag,
  type HostAccessor,
} from 'bun-xffi';
import * as Native from 'bun-winapi';
import { createAccessor, PipeCallLoopAccessor } from 'exoproc-accessors';
import { DetourInterceptManager } from 'exoproc-hooks';
import { DummyProcess } from 'exoproc-dummy';
import { getThunkRegistry, installCallThunk } from 'exoproc-thunks';

function toKB(bytes: bigint): number {
  return Number((bytes * 10n) / 1024n) / 10;
}

function getRamSnapshot(target: Native.Process, host: Native.Process) {
  const t = target.getMemoryInfo();
  const h = host.getMemoryInfo();
  return {
    targetWorkingSetKB: toKB(t.workingSetSize),
    targetPrivateKB: toKB(t.privateUsage),
    hostWorkingSetKB: toKB(h.workingSetSize),
    hostPrivateKB: toKB(h.privateUsage),
  };
}

function ramDelta(
  after: ReturnType<typeof getRamSnapshot>,
  before: ReturnType<typeof getRamSnapshot>,
) {
  return {
    targetWorkingSetDeltaKB: Number(
      (after.targetWorkingSetKB - before.targetWorkingSetKB).toFixed(1),
    ),
    targetPrivateDeltaKB: Number(
      (after.targetPrivateKB - before.targetPrivateKB).toFixed(1),
    ),
    hostWorkingSetDeltaKB: Number(
      (after.hostWorkingSetKB - before.hostWorkingSetKB).toFixed(1),
    ),
    hostPrivateDeltaKB: Number(
      (after.hostPrivateKB - before.hostPrivateKB).toFixed(1),
    ),
  };
}

function getModuleNames(pid: number): Set<string> {
  const snap = new Native.ToolhelpSnapshot(
    ToolhelpSnapshotFlag.MODULE | ToolhelpSnapshotFlag.MODULE32,
    pid,
  );
  try {
    return new Set([...snap.getModules()].map((m) => m.name.toLowerCase()));
  } finally {
    snap.close();
  }
}

function createDebugCounter() {
  const counts: Record<string, number> = {};
  const origDebug = console.debug;
  console.debug = (...args: unknown[]) => {
    const line = String(args[0] ?? '');
    const m = line.match(/^\[DebugAccessor\]\s+([a-zA-Z]+)\(/);
    if (m && m[1]) {
      counts[m[1]] = (counts[m[1]] ?? 0) + 1;
    }
  };
  return {
    reset() {
      for (const k of Object.keys(counts)) delete counts[k];
    },
    snapshot(): Record<string, number> {
      return { ...counts };
    },
    restore() {
      console.debug = origDebug;
    },
  };
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? 0;
}

async function main() {
  const hostProc = Native.Process.current();
  const proc = new DummyProcess();
  const targetProcHandle = Native.Process.open(proc.pid);
  const dbg = createDebugCounter();

  let nthreadHost: HostAccessor | undefined;
  let pipeCall: PipeCallLoopAccessor | undefined;
  let hooks: DetourInterceptManager<any> | undefined;
  let jshookHost: HostAccessor | undefined;

  try {
    const modulesBefore = getModuleNames(proc.pid);
    const ram0 = getRamSnapshot(targetProcHandle, hostProc);

    // 1. Cold attach (IndirectNThreadHostAccessor via createAccessor)
    const tAttach0 = performance.now();
    nthreadHost = await createAccessor(proc.pid, {
      hostOptions: { timeoutMs: 20000 },
    });
    const attachMs = performance.now() - tAttach0;
    const ramAfterAttach = getRamSnapshot(targetProcHandle, hostProc);

    // 2. Raw ReadProcessMemory / WriteProcessMemory latency
    const rawMem = new RemoteMemoryAccessor(proc.pid);
    const rwResults: Array<{ size: number; readUs: number; writeUs: number }> =
      [];
    for (const size of [8, 64, 4096]) {
      const addr = await rawMem.alloc(size);
      const payload = Buffer.alloc(size, 0x42);
      const iters = 200;
      const writeTimes: number[] = [];
      const readTimes: number[] = [];
      for (let i = 0; i < iters; i++) {
        const tw = performance.now();
        await rawMem.write(addr, payload);
        writeTimes.push((performance.now() - tw) * 1000);
        const tr = performance.now();
        await rawMem.read(addr, size);
        readTimes.push((performance.now() - tr) * 1000);
      }
      await rawMem.free(addr);
      rwResults.push({
        size,
        readUs: median(readTimes),
        writeUs: median(writeTimes),
      });
    }

    // 3. Remote call throughput: CreateRemoteThread vs NThread vs PipeCallLoop
    const crt = new RemoteCallableMemoryAccessor(proc.pid);
    const callIters = 100;
    const tCrt0 = performance.now();
    for (let i = 0; i < callIters; i++) {
      await crt.call(Kernel32Impl.GetCurrentProcessId);
    }
    const crtMs = performance.now() - tCrt0;

    nthreadHost.enableDebug();
    dbg.reset();
    const tN0 = performance.now();
    for (let i = 0; i < callIters; i++) {
      await nthreadHost.call(Kernel32Impl.GetCurrentProcessId);
    }
    const nMs = performance.now() - tN0;
    const nthreadCallOps = dbg.snapshot();

    dbg.reset();
    pipeCall = new PipeCallLoopAccessor(nthreadHost, { launchMode: 'direct' });
    const tPipeInit0 = performance.now();
    await pipeCall.init();
    const pipeInitMs = performance.now() - tPipeInit0;
    const pipeInitOps = dbg.snapshot();

    dbg.reset();
    const tP0 = performance.now();
    for (let i = 0; i < callIters; i++) {
      await pipeCall.call(Kernel32Impl.GetCurrentProcessId);
    }
    const pMs = performance.now() - tP0;
    const pipeCallOps = dbg.snapshot();
    await pipeCall.closeLoop();
    pipeCall = undefined;

    // 4. Native C detour (MinHook + TinyCC, zero IPC)
    const addSc = cmachinecode({
      source: 'return arg0 + arg1;',
      args: ['i32', 'i32'],
      returns: 'i32',
    });
    const addAddr = BigInt(await nthreadHost.machineCode(addSc));
    const addFn = createCFunction(
      addAddr,
      ['i32', ['i32', 'i32']],
      () => {
        throw new Error('remote only');
      },
      'add',
    );
    const loopFnSc = (target: bigint) =>
      cmachinecode({
        source: `
          int (*fn)(int, int) = (int(*)(int, int))0x${target.toString(16)}ULL;
          long long acc = 0;
          for (int i = 0; i < arg0; i++) acc += fn(i, 7);
          return acc;
        `,
        args: ['i32'],
        returns: 'i64',
      });
    const loopFn = createCFunction(
      BigInt(await nthreadHost.machineCode(loopFnSc(addAddr))),
      ['i64', ['i32']],
      () => {
        throw new Error('remote only');
      },
      'run_loop',
    );

    const nativeN = 100_000;
    const tBase0 = performance.now();
    await nthreadHost.call(loopFn, nativeN);
    const baseMs = performance.now() - tBase0;

    const minhook = new MinHook(proc.pid);
    const ramBeforeNativeHook = getRamSnapshot(targetProcHandle, hostProc);
    dbg.reset();
    const tMhInstall0 = performance.now();
    const mhHook = await minhook.create(nthreadHost, addFn);
    const detourSc = cmachinecode({
      source: `
        int (*orig)(int, int) = (int(*)(int, int))0x${mhHook.trampoline.toBigInt().toString(16)}ULL;
        return orig(arg0, arg1) + 1;
      `,
      args: ['i32', 'i32'],
      returns: 'i32',
    });
    const detourAddr = BigInt(await nthreadHost.machineCode(detourSc));
    await mhHook.enable(
      createCFunction(
        detourAddr,
        ['i32', ['i32', 'i32']],
        () => {
          throw new Error('remote only');
        },
        'detour',
      ),
    );
    const mhInstallMs = performance.now() - tMhInstall0;
    const nativeHookInstallOps = dbg.snapshot();
    const ramAfterNativeHook = getRamSnapshot(targetProcHandle, hostProc);

    nthreadHost.disableDebug();
    const tMh0 = performance.now();
    const mhSum = await nthreadHost.call(loopFn, nativeN);
    const mhMs = performance.now() - tMh0;

    await mhHook.disable();
    await mhHook.destroy();

    // 5. JS hook over shared NamedPipe (exoproc-hooks)
    const target2 = new DummyProcess();
    const target2Handle = Native.Process.open(target2.pid);
    try {
      const t2Ram0 = getRamSnapshot(target2Handle, hostProc);
      jshookHost = await createAccessor(target2.pid, {
        hostOptions: { timeoutMs: 20000 },
      });
      jshookHost.enableDebug();

      const jAddAddr = BigInt(await jshookHost.machineCode(addSc));
      const jAddFn = createCFunction(
        jAddAddr,
        ['i32', ['i32', 'i32']],
        () => {
          throw new Error('remote only');
        },
        'add',
      );
      const jSubSc = cmachinecode({
        source: 'return arg0 - arg1;',
        args: ['i32', 'i32'],
        returns: 'i32',
      });
      const jSubFn = createCFunction(
        BigInt(await jshookHost.machineCode(jSubSc)),
        ['i32', ['i32', 'i32']],
        () => {
          throw new Error('remote only');
        },
        'sub',
      );

      const crtCaller = new RemoteCallableMemoryAccessor(target2.pid);
      const reg = getThunkRegistry(jshookHost);
      const callThunk = await installCallThunk(jshookHost, {
        mode: 'packed',
        signature: { returns: 'i32', args: ['i32', 'i32'] },
      });
      const invokeAdd = async (a: number, b: number) => {
        const buf = Buffer.alloc(24 + 16);
        buf.writeBigUInt64LE(BigInt.asUintN(64, jAddAddr), 0);
        buf.writeBigUInt64LE(2n, 8);
        const param = await crtCaller.alloc(buf.length, null, 0x04);
        const paramAddr = BigInt(resolveAddress(param));
        buf.writeBigUInt64LE(paramAddr + 24n, 16);
        buf.writeBigUInt64LE(BigInt.asUintN(64, BigInt(a)), 24);
        buf.writeBigUInt64LE(BigInt.asUintN(64, BigInt(b)), 32);
        await crtCaller.write(param, buf);
        try {
          const r = await crtCaller.call(
            createCFunction(
              callThunk.address,
              ['i32', ['ptr']],
              () => {
                throw new Error('remote only');
              },
              'packed_call',
            ),
            paramAddr,
          );
          return Number(r);
        } finally {
          await crtCaller.free(param);
        }
      };

      hooks = new DetourInterceptManager(new MinHook(target2.pid));
      const hitTimes: number[] = [];
      let lastArgs: bigint[] = [];
      let lastOrig = 0n;
      const serve = hooks
        .serve(async (hit) => {
          const t0 = performance.now();
          lastArgs = await hooks!.getOriginalArgs(hit);
          lastOrig = await hooks!.callOriginal(hit, lastArgs[0]!, lastArgs[1]!);
          await hooks!.resume(hit, lastOrig + 100n);
          hitTimes.push((performance.now() - t0) * 1000);
        })
        .catch(() => {});

      const t2RamBeforeHook1 = getRamSnapshot(target2Handle, hostProc);
      dbg.reset();
      const tJs1 = performance.now();
      const h1 = await hooks.create(jshookHost, jAddFn);
      await h1.enable();
      const jshook1InstallMs = performance.now() - tJs1;
      const jshook1InstallOps = dbg.snapshot();
      const stats1 = reg.stats();
      const t2RamAfterHook1 = getRamSnapshot(target2Handle, hostProc);

      dbg.reset();
      const tJs2 = performance.now();
      const h2 = await hooks.create(jshookHost, jSubFn);
      await h2.enable();
      const jshook2InstallMs = performance.now() - tJs2;
      const jshook2InstallOps = dbg.snapshot();
      const stats2 = reg.stats();

      dbg.reset();
      const warm = await invokeAdd(1, 2);
      const warmArgs = lastArgs.map(String);
      const warmOrig = String(lastOrig);
      const jshook1HitOps = dbg.snapshot();

      hitTimes.length = 0;
      const jsIters = 50;
      for (let i = 0; i < jsIters; i++) {
        await invokeAdd(i, 7);
      }

      await h2.destroy();
      await h1.destroy();
      await hooks.close();
      hooks = undefined;
      await serve;

      const modulesAfter = getModuleNames(proc.pid);
      const addedModules = [...modulesAfter].filter(
        (m) => !modulesBefore.has(m),
      );

      console.log(
        JSON.stringify(
          {
            platform: process.platform,
            attachMs: Number(attachMs.toFixed(2)),
            pipeLoopInitMs: Number(pipeInitMs.toFixed(2)),
            rw: rwResults.map((r) => ({
              sizeBytes: r.size,
              readMedianUs: Number(r.readUs.toFixed(1)),
              writeMedianUs: Number(r.writeUs.toFixed(1)),
            })),
            remoteCalls100x: {
              createRemoteThreadMsPerCall: Number(
                (crtMs / callIters).toFixed(3),
              ),
              nthreadMsPerCall: Number((nMs / callIters).toFixed(3)),
              pipeCallLoopMsPerCall: Number((pMs / callIters).toFixed(3)),
              pipeVsNthreadSpeedup: Number((nMs / pMs).toFixed(2)),
              pipeVsCrtSpeedup: Number((crtMs / pMs).toFixed(2)),
            },
            nativeHook100kCalls: {
              installMs: Number(mhInstallMs.toFixed(2)),
              baselineMs: Number(baseMs.toFixed(2)),
              detourMs: Number(mhMs.toFixed(2)),
              overheadNsPerCall: Number(
                (((mhMs - baseMs) * 1e6) / nativeN).toFixed(2),
              ),
              checksum: String(mhSum),
            },
            jsHookNamedPipe: {
              install1Ms: Number(jshook1InstallMs.toFixed(2)),
              install2Ms: Number(jshook2InstallMs.toFixed(2)),
              capturedArgs: warmArgs,
              origResult: warmOrig,
              finalResult: warm,
              expectedFinal: 103,
              medianCallbackUs: Number(median(hitTimes).toFixed(1)),
            },
            thunkRegistry: {
              after1Hook: stats1,
              after2Hooks: stats2,
              extraBytesFor2ndHook:
                stats2.totalAllocatedBytes - stats1.totalAllocatedBytes,
            },
            ramBaseline: ram0,
            ramDeltaAfterAttach: ramDelta(ramAfterAttach, ram0),
            ramDeltaNativeMinHook: ramDelta(
              ramAfterNativeHook,
              ramBeforeNativeHook,
            ),
            ramDeltaJsHook1: ramDelta(t2RamAfterHook1, t2RamBeforeHook1),
            ramDeltaJsHookTotalVsRawTarget: ramDelta(t2RamAfterHook1, t2Ram0),
            debugAccessorOpCounts: {
              nthread100xCalls: nthreadCallOps,
              pipeLoopInit: pipeInitOps,
              pipeLoop100xCalls: pipeCallOps,
              nativeMinHookInstall: nativeHookInstallOps,
              jsHook1Install: jshook1InstallOps,
              jsHook2Install: jshook2InstallOps,
              jsHook1HitCallback: jshook1HitOps,
            },
            extraDllsLoaded: addedModules.length,
            addedDllNames: addedModules,
          },
          null,
          2,
        ),
      );
    } finally {
      target2Handle.close();
      if (jshookHost) await jshookHost.deinit().catch(() => {});
      await target2.stop();
    }
  } finally {
    dbg.restore();
    targetProcHandle.close();
    if (hooks) await hooks.close().catch(() => {});
    if (pipeCall) await pipeCall.closeLoop().catch(() => {});
    if (nthreadHost) await nthreadHost.deinit().catch(() => {});
    await proc.stop();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
