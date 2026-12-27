import { describe, expect, it } from 'bun:test';
import { DummyProcess } from 'exoproc-dummy';
import { createAccessor, PipeCallLoopAccessor } from 'exoproc-accessors';
import { Kernel32Impl, type HostAccessor } from 'bun-xffi';

describe('PipeCallLoopAccessor (NThread entered once -> NamedPipe CALL loop)', () => {
  it('executes 100 calls over NamedPipe after a single NThread entry and exits cleanly', async () => {
    const proc = new DummyProcess();
    let nthreadHost: HostAccessor | undefined;
    let pipeCall: PipeCallLoopAccessor | undefined;
    try {
      nthreadHost = await createAccessor(proc.pid, {
        hostOptions: { timeoutMs: 20000 },
      });

      // Baseline: raw NThread.call latency
      const nStart = performance.now();
      let baselinePid = 0n;
      for (let i = 0; i < 100; i++) {
        baselinePid = BigInt(
          await nthreadHost.call(Kernel32Impl.GetCurrentProcessId),
        );
      }
      const nMs = performance.now() - nStart;
      const expectedTid = BigInt(
        await nthreadHost.call(Kernel32Impl.GetCurrentThreadId),
      );
      expect(Number(baselinePid)).toBe(proc.pid);

      // Enter PipeCallLoop ONCE via NThread (zero CreateThread!)
      pipeCall = new PipeCallLoopAccessor(nthreadHost, {
        launchMode: 'direct',
      });
      await pipeCall.init();

      const pStart = performance.now();
      let pipePid = 0n;
      for (let i = 0; i < 100; i++) {
        pipePid = BigInt(await pipeCall.call(Kernel32Impl.GetCurrentProcessId));
      }
      const pipeTid = BigInt(
        await pipeCall.call(Kernel32Impl.GetCurrentThreadId),
      );
      const pMs = performance.now() - pStart;

      expect(Number(pipePid)).toBe(proc.pid);
      expect(pipeTid).toBe(expectedTid);

      console.log(
        `[PipeCallLoop bench] 100x GetCurrentProcessId: NThread=${nMs.toFixed(2)}ms (${(nMs / 100).toFixed(3)}ms/call) vs PipeCallLoop=${pMs.toFixed(2)}ms (${(pMs / 100).toFixed(3)}ms/call) => ${(nMs / pMs).toFixed(2)}x faster`,
      );

      // Clean RESUME exit returns target thread back to NThread (without tearing down backend!)
      await pipeCall.closeLoop();
      pipeCall = undefined;

      const afterPid = BigInt(
        await nthreadHost.call(Kernel32Impl.GetCurrentProcessId),
      );
      expect(Number(afterPid)).toBe(proc.pid);
    } finally {
      if (pipeCall) await pipeCall.closeLoop().catch(() => {});
      if (nthreadHost) await nthreadHost.deinit().catch(() => {});
      await proc.stop();
    }
  }, 30000);
});
