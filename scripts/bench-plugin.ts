import { spawn, type ChildProcess } from 'node:child_process';
import type { ExoprocSdkServices } from 'exoproc/sdk';
import type { ExoprocPlugin } from 'exoproc-plugin-sdk';

interface TargetProcess {
  pid: number;
  stop(): Promise<void>;
}

async function spawnTarget(): Promise<TargetProcess> {
  const child: ChildProcess = spawn(
    'ping.exe',
    ['127.0.0.1', '-n', '1000000'],
    {
      stdio: 'ignore',
      windowsHide: true,
    },
  );
  if (!child.pid) {
    throw new Error('Failed to spawn ping.exe target');
  }
  const pid = child.pid;
  await new Promise((r) => setTimeout(r, 1500));
  return {
    pid,
    async stop() {
      if (child.exitCode === null) {
        const exited = new Promise<void>((resolve) => {
          child.once('exit', () => resolve());
        });
        child.kill();
        await Promise.race([
          exited,
          new Promise<void>((resolve) => setTimeout(resolve, 2000)),
        ]);
      }
    },
  };
}

function toKB(bytes: bigint): number {
  return Number((bytes * 10n) / 1024n) / 10;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.floor((p / 100) * s.length));
  return s[idx] ?? 0;
}

function dist(values: number[], digits = 1) {
  return {
    p50: Number(percentile(values, 50).toFixed(digits)),
    p95: Number(percentile(values, 95).toFixed(digits)),
  };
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

const benchPlugin: ExoprocPlugin = {
  name: 'bench',
  version: '0.1.0',
  description: 'Runs Exoproc benchmarks directly against the host AOT engine.',
  registerCli(cli) {
    cli.registerCommand({
      name: 'bench',
      summary: 'Run Exoproc performance and memory benchmarks',
      async run(_argv, ctx) {
        const sdk = ctx.requireService<ExoprocSdkServices>('exoproc.sdk');
        const {
          cmachinecode,
          createCFunction,
          Kernel32Impl,
          RemoteCallableMemoryAccessor,
          RemoteMemoryAccessor,
          resolveAddress,
          ToolhelpSnapshotFlag,
        } = sdk.xffi;
        const { Process, ToolhelpSnapshot } = sdk.winapi;
        const { createAccessor, PipeCallLoopAccessor } = sdk.accessors;
        const { DetourInterceptManager } = sdk.hooks;
        const { MinHook } = sdk.minhook;
        const { getThunkRegistry, installCallThunk } = sdk.thunks;

        const getRamSnapshot = (
          target: ReturnType<typeof Process.open>,
          host: ReturnType<typeof Process.current>,
        ) => {
          const t = target.getMemoryInfo();
          const h = host.getMemoryInfo();
          return {
            targetWorkingSetKB: toKB(t.workingSetSize),
            targetPrivateKB: toKB(t.privateUsage),
            hostWorkingSetKB: toKB(h.workingSetSize),
            hostPrivateKB: toKB(h.privateUsage),
          };
        };

        const ramDelta = (
          after: ReturnType<typeof getRamSnapshot>,
          before: ReturnType<typeof getRamSnapshot>,
        ) => ({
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
        });

        const getModuleNames = (pid: number): Set<string> => {
          const snap = new ToolhelpSnapshot(
            ToolhelpSnapshotFlag.MODULE | ToolhelpSnapshotFlag.MODULE32,
            pid,
          );
          try {
            return new Set(
              [...snap.getModules()].map((m) => m.name.toLowerCase()),
            );
          } finally {
            snap.close();
          }
        };

        const hostProc = Process.current();
        const proc = await spawnTarget();
        const targetProcHandle = Process.open(proc.pid);
        const dbg = createDebugCounter();

        let nthreadHost: Awaited<ReturnType<typeof createAccessor>> | undefined;
        let pipeCall: InstanceType<typeof PipeCallLoopAccessor> | undefined;
        let hooks: InstanceType<typeof DetourInterceptManager> | undefined;
        let jshookHost: Awaited<ReturnType<typeof createAccessor>> | undefined;

        try {
          // 1. Attach latency against a Sleep(1) thread (avoids ping.exe's 1s timer jitter)
          const attachSamples: number[] = [];
          const attachProc = await spawnTarget();
          try {
            const attachMem = new RemoteMemoryAccessor(attachProc.pid);
            const sleepAddr = BigInt(resolveAddress(Kernel32Impl.Sleep));
            const stopBufAddr = BigInt(
              resolveAddress(await attachMem.alloc(4, null, 0x04)),
            );
            await attachMem.write(stopBufAddr, Buffer.alloc(4));
            const loopSc = cmachinecode({
              source: `
                void (*sleepFn)(unsigned int) = (void(*)(unsigned int))0x${sleepAddr.toString(16)}ULL;
                volatile int *stop = (volatile int*)0x${stopBufAddr.toString(16)}ULL;
                while (!*stop) sleepFn(1);
                return 0;
              `,
              args: ['ptr'],
              returns: 'u32',
            });
            const loopAddr = BigInt(await attachMem.machineCode(loopSc));
            const attachProcHandle = Kernel32Impl.OpenProcess(
              0x1f0fff,
              0,
              attachProc.pid,
            );
            if (!attachProcHandle) {
              throw new Error('OpenProcess failed for attach target');
            }
            const tidBuf = Buffer.alloc(4);
            const hSleepThread = Kernel32Impl.CreateRemoteThread(
              attachProcHandle,
              null,
              0n,
              loopAddr,
              null,
              0,
              tidBuf,
            );
            if (!hSleepThread) {
              Kernel32Impl.CloseHandle(attachProcHandle);
              throw new Error('CreateRemoteThread failed for Sleep(1) loop');
            }
            const sleepTid = tidBuf.readUInt32LE(0);
            try {
              await new Promise((r) => setTimeout(r, 25));
              for (let i = 0; i < 5; i++) {
                const t0 = performance.now();
                const h = await createAccessor(sleepTid, {
                  idType: 'thread',
                  hostOptions: { timeoutMs: 20000 },
                });
                attachSamples.push(performance.now() - t0);
                await h.deinit();
              }
            } finally {
              await attachMem.write(stopBufAddr, Buffer.from([1, 0, 0, 0]));
              Kernel32Impl.WaitForSingleObject(hSleepThread, 1000);
              Kernel32Impl.CloseHandle(hSleepThread);
              Kernel32Impl.CloseHandle(attachProcHandle);
            }
          } finally {
            await attachProc.stop();
          }

          const modulesBefore = getModuleNames(proc.pid);
          const ram0 = getRamSnapshot(targetProcHandle, hostProc);

          nthreadHost = await createAccessor(proc.pid, {
            hostOptions: { timeoutMs: 20000 },
          });
          const ramAfterAttach = getRamSnapshot(targetProcHandle, hostProc);

          // 2. Raw ReadProcessMemory / WriteProcessMemory latency (p50/p95)
          const rawMem = new RemoteMemoryAccessor(proc.pid);
          const rwResults: Array<{
            sizeBytes: number;
            readUs: { p50: number; p95: number };
            writeUs: { p50: number; p95: number };
          }> = [];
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
              sizeBytes: size,
              readUs: dist(readTimes),
              writeUs: dist(writeTimes),
            });
          }

          // 3. Remote call throughput: CRT vs NThread vs PipeCallLoop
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
          pipeCall = new PipeCallLoopAccessor(nthreadHost, {
            launchMode: 'direct',
          });
          const tPipeInit0 = performance.now();
          await pipeCall.init();
          const pipeInitMs = performance.now() - tPipeInit0;
          const pipeInitOps = dbg.snapshot();

          const tP0 = performance.now();
          for (let i = 0; i < callIters; i++) {
            await pipeCall.call(Kernel32Impl.GetCurrentProcessId);
          }
          const pMs = performance.now() - tP0;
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
          const ramBeforeNativeHook = getRamSnapshot(
            targetProcHandle,
            hostProc,
          );
          dbg.reset();
          const tCreate0 = performance.now();
          const mhHook = await minhook.create(nthreadHost, addFn);
          const mhCreateMs = performance.now() - tCreate0;

          const tCompile0 = performance.now();
          const detourSc = cmachinecode({
            source: `
              int (*orig)(int, int) = (int(*)(int, int))0x${mhHook.trampoline.toBigInt().toString(16)}ULL;
              return orig(arg0, arg1) + 1;
            `,
            args: ['i32', 'i32'],
            returns: 'i32',
          });
          const mhCompileMs = performance.now() - tCompile0;

          const tEnable0 = performance.now();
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
          const mhEnableMs = performance.now() - tEnable0;
          const nativeHookInstallOps = dbg.snapshot();
          const ramAfterNativeHook = getRamSnapshot(targetProcHandle, hostProc);

          nthreadHost.disableDebug();
          const tMh0 = performance.now();
          const mhSum = await nthreadHost.call(loopFn, nativeN);
          const mhMs = performance.now() - tMh0;

          await mhHook.disable();
          await mhHook.destroy();

          // 5. JS hook over shared NamedPipe (exoproc-hooks)
          const target2 = await spawnTarget();
          const target2Handle = Process.open(target2.pid);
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
                lastOrig = await hooks!.callOriginal(
                  hit,
                  lastArgs[0]!,
                  lastArgs[1]!,
                );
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

            const warm = await invokeAdd(1, 2);
            const warmArgs = lastArgs.map(String);
            const warmOrig = String(lastOrig);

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
                  tool: 'exoproc-bench-plugin',
                  hostVersion: ctx.hostVersion,
                  env: `${process.platform}-x64`,
                  attachMs: dist(attachSamples, 2),
                  pipeLoopInitMs: Number(pipeInitMs.toFixed(2)),
                  rw: rwResults,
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
                    createMs: Number(mhCreateMs.toFixed(2)),
                    compileMs: Number(mhCompileMs.toFixed(2)),
                    enableMs: Number(mhEnableMs.toFixed(2)),
                    installWithoutCompileMs: Number(
                      (mhCreateMs + mhEnableMs).toFixed(2),
                    ),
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
                    callbackUs: dist(hitTimes, 1),
                    ipcNote:
                      'Out-of-process NamedPipe (getOriginalArgs + callOriginal + resume); bypasses DebugMemoryAccessor',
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
                  ramDeltaJsHookTotalVsRawTarget: ramDelta(
                    t2RamAfterHook1,
                    t2Ram0,
                  ),
                  debugAccessorOpCounts: {
                    nthread100xCalls: nthreadCallOps,
                    pipeLoopInit: pipeInitOps,
                    pipeLoop100xCalls: {
                      transport: 'NamedPipe',
                      rpcCalls: callIters,
                    },
                    nativeMinHookInstall: nativeHookInstallOps,
                    jsHook1Install: jshook1InstallOps,
                    jsHook2Install: jshook2InstallOps,
                  },
                  extraModulesLoaded: addedModules.length,
                  addedModuleNames: addedModules,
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
      },
    });
  },
};

export default benchPlugin;
