import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mcp } from 'exoproc';
import { DummyProcess } from 'exoproc-dummy';

const {
  createMcpServer,
  listProcesses,
  disassembleBytes,
  listHooks,
  isNativeDetourSpec,
  resolveAbiSignature,
  executeLocalCode,
  spawnProcess,
  executeCommand,
  listWindows,
  openAccessor,
  closeAccessor,
  executeCode,
  readMemory,
  writeMemory,
  allocateMemory,
} = mcp;

describe('exoproc-mcp', () => {
  it('creates MCP server instance with all tools registered', () => {
    const server = createMcpServer();
    assert.ok(server);
  });

  it('spawns a process via spawnProcess', async () => {
    const isWin = process.platform === 'win32';
    const res = await spawnProcess({
      command: isWin ? 'cmd.exe' : 'echo',
      args: isWin ? ['/c', 'echo', 'hello'] : ['hello'],
    });
    assert.equal(res.success, true);
    assert.ok(typeof res.pid === 'number');
    assert.ok(res.pid > 0);
  });

  it('executes a command via executeCommand', async () => {
    const res = await executeCommand({
      command: 'echo "hello from mcp command test"',
    });
    assert.equal(res.success, true);
    assert.match(res.stdout, /hello from mcp command test/);
    assert.equal(res.exitCode, 0);
  });

  it('executes local code snippet and captures logs via executeLocalCode', async () => {
    const res = await executeLocalCode({
      code: `
        print("Executing AI test snippet...");
        const a = 100;
        const b = 200;
        print("Result computation:", a + b);
        ({ sum: a + b, ok: true })
      `,
    });

    assert.equal(res.success, true);
    assert.deepEqual(res.result, { sum: 300, ok: true });
    assert.equal(res.logs.length, 2);
    assert.equal(res.logs[0], 'Executing AI test snippet...');
    assert.equal(res.logs[1], 'Result computation: 300');
  });

  it('forcefully cancels blocking Win32 calls in executeLocalCode on timeoutMs', async () => {
    const started = performance.now();
    const res = await executeLocalCode({
      timeoutMs: 400,
      code: `
        await Sleep(5000);
        return "should-not-finish";
      `,
    });
    const elapsed = performance.now() - started;

    assert.equal(res.success, false);
    assert.match(String(res.result?.error ?? ''), /timed out/i);
    assert.ok(elapsed < 2500, `expected early timeout, got ${elapsed}ms`);

    // Global worker accessor must recover cleanly right after a timeout reset
    const after = await executeLocalCode({
      code: `return await GetCurrentProcessId();`,
    });
    assert.equal(after.success, true);
    assert.equal(Number(after.result), process.pid);
  });

  it('lists host processes', async () => {
    const procs = await listProcesses();
    assert.ok(Array.isArray(procs));
    assert.ok(procs.length > 0);
    assert.ok(typeof procs[0]?.pid === 'number');
  });

  it('disassembles machine code via Capstone', async () => {
    const res = await disassembleBytes({
      bytesHex: '48b82a000000000000004883c00ac3',
    });
    assert.equal(res.success, true);
    assert.ok(res.instructions.length >= 1);
  });

  it('lists active hooks correctly when none installed', () => {
    const hooks = listHooks();
    assert.deepEqual(hooks, { hooks: [] });
  });

  it('auto-infers win32-abi signatures and owning DLL for hook_install targets', () => {
    const sm = resolveAbiSignature('user32.dll!SendMessageW');
    assert.ok(sm);
    assert.equal(sm.dll, 'user32.dll');
    assert.equal(sm.args.length, 4);
    // Ensure human-readable type names (never numeric FFIType enum strings like "8"/"6")
    for (const t of [...sm.args, sm.returns]) {
      assert.ok(!/^\d+$/.test(String(t)), `unexpected numeric type: ${t}`);
    }

    // Bare name resolves owning DLL automatically
    const bare = resolveAbiSignature('SendMessageA');
    assert.ok(bare);
    assert.equal(bare.dll, 'user32.dll');
    assert.equal(bare.args.length, 4);

    // Mis-qualified DLL still finds the true owner in win32-abi
    const mis = resolveAbiSignature('kernel32!SendMessageA');
    assert.ok(mis);
    assert.equal(mis.dll, 'user32.dll');
    assert.equal(mis.args.length, 4);

    const cf = resolveAbiSignature('kernel32.dll!CreateFileA');
    assert.ok(cf);
    assert.equal(cf.args.length, 7);

    const ws = resolveAbiSignature('ws2_32.dll!send');
    assert.ok(ws);
    assert.equal(ws.dll, 'ws2_32.dll');
    assert.equal(ws.args.length, 4);

    assert.equal(resolveAbiSignature('0x7ff700001000'), undefined);
  });

  it('auto-detects native detour vs JS callback from handler', () => {
    assert.equal(isNativeDetourSpec('0xba1f650070'), true);
    assert.equal(isNativeDetourSpec('kernel32.dll!GetCurrentThreadId'), true);
    assert.equal(isNativeDetourSpec('SendMessageA'), true);
    assert.equal(
      isNativeDetourSpec('return await callOriginal(...args);'),
      false,
    );
    assert.equal(isNativeDetourSpec('if (args[0] === 1n) return 0n;'), false);
    assert.equal(isNativeDetourSpec(''), false);
  });

  it('lists desktop windows', async () => {
    const windows = await listWindows();
    assert.ok(Array.isArray(windows));
  });

  it(
    'manages accessor session lifecycle and runs remote code via executeCode and readMemory',
    { timeout: 40000 },
    async () => {
      const proc = new DummyProcess();
      try {
        const session = await openAccessor({ pid: proc.pid });

        assert.equal(session.success, true);
        assert.equal(session.pid, proc.pid);
        assert.ok(session.sessionId);
        assert.ok(session.sessionFile);
        assert.ok(session.sessionData);

        // Execute remote code with sessionId
        const execRes = await executeCode({
          session: session.sessionId,
          code: 'const a = 123; const b = 456; return { sum: a + b };',
        });
        assert.equal(execRes.success, true);
        assert.deepEqual(execRes.result, { sum: 579 });

        // Execute remote code with sessionFile
        const execFileRes = await executeCode({
          session: session.sessionFile,
          code: 'return 77 + 33;',
        });
        assert.equal(execFileRes.success, true);
        assert.equal(execFileRes.result, 110);

        // Allocate memory in remote process
        const allocRes = await allocateMemory({
          session: session.sessionId,
          size: 64,
        });
        assert.ok(allocRes.address);

        // Write memory
        const writeRes = await writeMemory({
          session: session.sessionId,
          address: allocRes.address,
          hex: '12345678',
        });
        assert.equal(writeRes.success, true);

        // Read memory back
        const memRes = await readMemory({
          session: session.sessionId,
          address: allocRes.address,
          size: 4,
        });
        assert.equal(memRes.size, 4);
        assert.equal(memRes.hex, '12345678');

        // Close session
        const closeRes = await closeAccessor({ session: session.sessionId });
        assert.equal(closeRes.success, true);
      } finally {
        await proc.stop();
      }
    },
  );
});
