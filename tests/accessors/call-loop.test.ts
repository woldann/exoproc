import net from 'node:net';
import { expect, test, describe } from 'bun:test';
import { Kernel32Impl, cmachinecode, createCFunction } from 'bun-xffi';
import {
  PipeCallAccessor,
  SocketCallLoopAccessor,
  createAccessor,
} from 'exoproc-accessors';
import { getGlobalDummyProcess } from 'exoproc-dummy';
import {
  HOOK_ACTION,
  HOOK_CALL_HEADER_SIZE,
  HOOK_SUBTYPE,
} from 'exoproc-thunks';
import { FrameDecoder, FrameType, encodeFrame } from 'exoproc-utils';

describe('PipeCallAccessor (launchMode: none & direct) and SocketCallLoopAccessor', () => {
  test("PipeCallAccessor with launchMode: 'none' owns the NamedPipe server and handles CALL frames without injecting a loop", async () => {
    const pipe = new PipeCallAccessor(process.pid, {
      launchMode: 'none',
      timeoutMs: 5000,
    });

    await pipe.init();
    const decoder = new FrameDecoder();
    const seen: Array<{ addr: bigint; args: bigint[] }> = [];
    const client = net.connect(pipe.pipePath);

    try {
      await new Promise<void>((resolve, reject) => {
        client.once('connect', resolve);
        client.once('error', reject);
      });
      while (!pipe.isConnected) {
        await Bun.sleep(1);
      }

      client.on('data', (chunk: Buffer) => {
        for (const frame of decoder.push(chunk)) {
          if (
            frame.type === FrameType.CALLBACK_RES &&
            frame.payload.readUInt8(0) === HOOK_ACTION.CALL
          ) {
            const argCount = frame.payload.readUInt32LE(4);
            const addr = frame.payload.readBigUInt64LE(8);
            const args: bigint[] = [];
            for (let i = 0; i < argCount; i++) {
              args.push(
                frame.payload.readBigUInt64LE(HOOK_CALL_HEADER_SIZE + i * 8),
              );
            }
            seen.push({ addr, args });
            const res = Buffer.alloc(24);
            res.writeUInt8(HOOK_SUBTYPE.CALL_RESULT, 0);
            res.writeBigUInt64LE((args[0] ?? 0n) + (args[1] ?? 0n), 16);
            client.write(encodeFrame(FrameType.CALLBACK_REQ, 1, res));
          }
        }
      });

      const fn = createCFunction(0x1234, ['i32', ['i32', 'i32']]);
      expect(await pipe.call(fn, 19, 23)).toBe(42);
      expect(seen).toEqual([{ addr: 0x1234n, args: [19n, 23n] }]);
    } finally {
      client.destroy();
      await pipe.deinit();
    }
  });

  test('runs PipeCallAccessor (setup: true) and SocketCallLoopAccessor (TCP) in one target session', async () => {
    const proc = getGlobalDummyProcess();
    const nthreadHost = await createAccessor(proc.pid, {
      hostOptions: { timeoutMs: 20000 },
    });

    const addSc = cmachinecode({
      source: 'return arg0 + arg1 + arg2;',
      args: ['i32', 'i32', 'i32'],
      returns: 'i32',
    });
    const addAddr = await nthreadHost.machineCode(addSc);
    const addFn = createCFunction(addAddr, ['i32', ['i32', 'i32', 'i32']]);

    try {
      const tN0 = performance.now();
      for (let i = 0; i < 100; i++) {
        expect(
          Number(await nthreadHost.call(Kernel32Impl.GetCurrentProcessId)),
        ).toBe(proc.pid);
      }
      const nMs = performance.now() - tN0;

      // 1. PipeCallAccessor (launchMode: 'direct')
      const pipeCall = new PipeCallAccessor(nthreadHost, {
        launchMode: 'direct',
        timeoutMs: 10000,
      });
      try {
        await pipeCall.init();
        expect(await pipeCall.call(addFn, 10, 20, 12)).toBe(42);
        const tP0 = performance.now();
        for (let i = 0; i < 100; i++) {
          expect(await pipeCall.call(Kernel32Impl.GetCurrentProcessId)).toBe(
            proc.pid,
          );
        }
        const pMs = performance.now() - tP0;
        console.log(
          `[PipeCallAccessor]       100x: ${pMs.toFixed(2)}ms (${(pMs / 100).toFixed(3)}ms/call) vs NThread ${nMs.toFixed(2)}ms`,
        );
      } finally {
        await pipeCall.closeLoop().catch(() => {});
      }

      // 2. SocketCallLoopAccessor (TCP loopback)
      const tcpLoop = new SocketCallLoopAccessor(nthreadHost, {
        launchMode: 'direct',
        timeoutMs: 10000,
      });
      try {
        await tcpLoop.init();
        expect(await tcpLoop.call(addFn, 10, 20, 12)).toBe(42);
        const tT0 = performance.now();
        for (let i = 0; i < 100; i++) {
          expect(await tcpLoop.call(Kernel32Impl.GetCurrentProcessId)).toBe(
            proc.pid,
          );
        }
        const tMs = performance.now() - tT0;
        console.log(
          `[SocketCallLoopAccessor] 100x: ${tMs.toFixed(2)}ms (${(tMs / 100).toFixed(3)}ms/call) vs NThread ${nMs.toFixed(2)}ms`,
        );
      } finally {
        await tcpLoop.closeLoop().catch(() => {});
      }
    } finally {
      await nthreadHost.deinit();
    }
  }, 60000);
});
