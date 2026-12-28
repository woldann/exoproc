import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  runOn,
  execute,
  compileScript,
  createScope,
  Win32,
  win32Symbols,
  dualFunctions,
  resolveWin32Symbol,
  GetModuleHandle,
  MessageBox,
  type IMemoryAccessor,
  type ICallableMemoryAccessor,
} from '../../packages/xffi/src/index.js';

describe('xffi runner and ambient Win32 symbols', () => {
  // Simple mock accessor that tracks calls
  const createMockAccessor = () => {
    const calls: { target: any; args: any[] }[] = [];
    const acc = {
      read: async () => Buffer.alloc(0),
      write: async () => 0,
      alloc: async () => 0x1000n,
      allocNear: async () => 0x1000n,
      free: async () => true,
      protect: async () => 0x40,
      query: async () => ({}) as any,
      scan: async function* () {},
      call: async (fn: any, ...args: any[]) => {
        calls.push({ target: fn, args });
        return 0x1234n;
      },
      machineCode: async () => 0x2000,
    };
    return {
      acc: acc as unknown as ICallableMemoryAccessor,
      calls,
    };
  };

  it('populates win32Symbols and dualFunctions registry correctly', () => {
    assert.ok(win32Symbols.GetModuleHandleA);
    assert.ok(win32Symbols.GetModuleHandleW);
    assert.ok(win32Symbols.VirtualAlloc);

    assert.ok(dualFunctions.has('GetModuleHandle'));
    assert.ok(dualFunctions.has('MessageBox'));
    assert.ok(dualFunctions.has('CreateFile'));
  });

  it('resolves dual A/W functions with Unicode preference by default', () => {
    const defaultMsgBox = resolveWin32Symbol('MessageBox', true);
    assert.equal(defaultMsgBox, win32Symbols.MessageBoxW);

    const ansiMsgBox = resolveWin32Symbol('MessageBox', false);
    assert.equal(ansiMsgBox, win32Symbols.MessageBoxA);

    const defaultMod = resolveWin32Symbol('GetModuleHandle', true);
    assert.equal(defaultMod, win32Symbols.GetModuleHandleW);

    const ansiMod = resolveWin32Symbol('GetModuleHandle', false);
    assert.equal(ansiMod, win32Symbols.GetModuleHandleA);
  });

  it('runs async callback with runOn and injects scope variables', async () => {
    const { acc } = createMockAccessor();

    const result = await runOn(acc, async (scope) => {
      assert.equal(scope.accessor, acc);
      assert.equal(scope.memory, acc);
      assert.ok(scope.Kernel32);
      assert.ok(scope.User32);
      assert.ok(typeof scope.GetModuleHandle === 'function');
      assert.ok(typeof scope.MessageBox === 'function');
      assert.ok(typeof scope.VirtualAlloc === 'function');
      return 100;
    });

    assert.equal(result, 100);
  });

  it('executes string code with bare identifiers in scope', async () => {
    const { acc } = createMockAccessor();

    const result = await runOn(
      acc,
      `
      if (typeof GetModuleHandle !== 'function') throw new Error('GetModuleHandle missing');
      if (typeof MessageBox !== 'function') throw new Error('MessageBox missing');
      if (typeof VirtualAlloc !== 'function') throw new Error('VirtualAlloc missing');
      return 42;
    `,
    );

    assert.equal(result, 42);
  });

  it('honors Unicode vs ANSI toggle in runOn options', async () => {
    const { acc } = createMockAccessor();

    // Default: Unicode
    await runOn(acc, async (scope) => {
      assert.equal(scope.MessageBox.address, win32Symbols.MessageBoxW.address);
      assert.equal(scope.MessageBox.name, win32Symbols.MessageBoxW.name);
      assert.equal(
        scope.GetModuleHandle.address,
        win32Symbols.GetModuleHandleW.address,
      );
      assert.equal(
        scope.GetModuleHandle.name,
        win32Symbols.GetModuleHandleW.name,
      );
    });

    // ANSI mode
    await runOn(
      acc,
      async (scope) => {
        assert.equal(
          scope.MessageBox.address,
          win32Symbols.MessageBoxA.address,
        );
        assert.equal(scope.MessageBox.name, win32Symbols.MessageBoxA.name);
        assert.equal(
          scope.GetModuleHandle.address,
          win32Symbols.GetModuleHandleA.address,
        );
        assert.equal(
          scope.GetModuleHandle.name,
          win32Symbols.GetModuleHandleA.name,
        );
      },
      { preferUnicode: false },
    );
  });

  it('routes calls automatically through active accessor inside runOn', async () => {
    const { acc, calls } = createMockAccessor();

    await runOn(acc, async (scope) => {
      const res = await scope.VirtualAlloc(0, 0x1000, 0x3000, 0x40);
      assert.equal(res, 0x1234n);
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.args[0], 0);
    assert.equal(calls[0]?.args[1], 0x1000);
  });

  it('resolves functions via Win32 proxy dynamically on bound scope', async () => {
    const { acc, calls } = createMockAccessor();

    await runOn(acc, async (scope) => {
      const res = await scope.Win32.VirtualAlloc(0, 0x1000, 0x3000, 0x40);
      assert.equal(res, 0x1234n);
    });

    assert.equal(calls.length, 1);
  });

  it('provides formatted print in scope and forwards logs via onLog', async () => {
    const { acc } = createMockAccessor();
    const logs: string[] = [];

    await runOn(
      acc,
      async (scope) => {
        scope.print('Hello', 123, 456n, { foo: 'bar' });
      },
      {
        onLog: (l) => logs.push(l),
      },
    );

    assert.equal(logs.length, 1);
    assert.equal(logs[0], 'Hello 123 456n {"foo":"bar"}');
  });

  it('allows hybrid execution combining Win32 API calls and custom globals', async () => {
    const { acc, calls } = createMockAccessor();
    const logs: string[] = [];

    const mockPlugin = {
      now: () => 1700000000n,
    };

    const res = await execute<{ time: bigint; hModule: bigint }>(
      acc,
      `
        const time = plugin.now();
        print("Plugin time:", time);

        // Win32 call in the same scope:
        const hModule = await GetModuleHandle("kernel32.dll");
        print("Kernel32:", hModule);

        return { time, hModule };
      `,
      {
        globals: { plugin: mockPlugin },
        onLog: (l) => logs.push(l),
      },
    );

    assert.equal(res.time, 1700000000n);
    assert.equal(res.hModule, 0x1234n);
    assert.equal(calls.length, 1); // GetModuleHandle was routed to acc.call
    assert.equal(logs.length, 2);
    assert.equal(logs[0], 'Plugin time: 1700000000n');
  });

  it('exposes all C-style Win32 #define constants, structs, macros, and type helpers globally in execute', async () => {
    const { acc } = createMockAccessor();

    const res = await execute<any>(
      acc,
      `
        const rc = new RECT({ left: 10, top: 20, right: 110, bottom: 220 });
        const pt = new POINT({ x: 5, y: 15 });
        const lparam = MAKELPARAM(300, 400);
        return {
          wmSetText: WM_SETTEXT,
          wmChar: WM_CHAR,
          wmKeyDown: WM_KEYDOWN,
          emSetSel: EM_SETSEL,
          emReplaceSel: EM_REPLACESEL,
          bmClick: BM_CLICK,
          vkReturn: VK_RETURN,
          memCommit: MEM_COMMIT,
          pageRW: PAGE_READWRITE,
          nullVal: NULL,
          trueVal: TRUE,
          falseVal: FALSE,
          rgbVal: RGB(255, 128, 0),
          lo: LOWORD(lparam),
          hi: HIWORD(lparam),
          rectWidth: rc.right - rc.left,
          ptY: pt.y,
          rectSize: sizeof(RECT),
          hasSendMessage: typeof SendMessage === 'function',
          hasFindWindowEx: typeof FindWindowEx === 'function',
          hasSetWindowText: typeof SetWindowText === 'function',
          hwndCast: HWND('0x10062'),
        };
      `,
    );

    assert.equal(res.wmSetText, 0x000c);
    assert.equal(res.wmChar, 0x0102);
    assert.equal(res.wmKeyDown, 0x0100);
    assert.equal(res.emSetSel, 0x00b1);
    assert.equal(res.emReplaceSel, 0x00c2);
    assert.equal(res.bmClick, 0x00f5);
    assert.equal(res.vkReturn, 0x0d);
    assert.equal(res.memCommit, 0x1000);
    assert.equal(res.pageRW, 0x04);
    assert.equal(res.nullVal, 0);
    assert.equal(res.trueVal, 1);
    assert.equal(res.falseVal, 0);
    assert.equal(res.rgbVal, 255 | (128 << 8));
    assert.equal(res.lo, 300);
    assert.equal(res.hi, 400);
    assert.equal(res.rectWidth, 100);
    assert.equal(res.ptY, 15);
    assert.equal(res.rectSize, 16);
    assert.equal(res.hasSendMessage, true);
    assert.equal(res.hasFindWindowEx, true);
    assert.equal(res.hasSetWindowText, true);
    assert.equal(res.hwndCast, 0x10062);
  });

  it('supports real ES module imports with isolated per-call exoproc:win32 scopes', async () => {
    const mockA = createMockAccessor();
    const mockB = createMockAccessor();
    const [resA, resB] = await Promise.all([
      execute<{ tag: string; ret: bigint }>(
        mockA.acc,
        `
          import { VirtualAlloc } from 'exoproc:win32';
          const ret = await VirtualAlloc(0, 0x100, 0x3000, 0x40);
          return { tag: tagValue, ret };
        `,
        { globals: { tagValue: 'A' } },
      ),
      execute<{ tag: string; ret: bigint }>(
        mockB.acc,
        `
          import { VirtualAlloc } from 'exoproc:scope';
          const ret = await VirtualAlloc(0, 0x200, 0x3000, 0x40);
          return { tag: tagValue, ret };
        `,
        { globals: { tagValue: 'B' } },
      ),
    ]);

    assert.equal(resA.tag, 'A');
    assert.equal(resB.tag, 'B');
    assert.equal(resA.ret, 0x1234n);
    assert.equal(resB.ret, 0x1234n);
    assert.equal(mockA.calls.length, 1);
    assert.equal(mockA.calls[0]?.args[1], 0x100);
    assert.equal(mockB.calls.length, 1);
    assert.equal(mockB.calls[0]?.args[1], 0x200);
  });

  it('compiles reusable TS handlers once with compileScript and caches per-accessor scopes', async () => {
    const mockA = createMockAccessor();
    const mockB = createMockAccessor();
    const compiled = compileScript<number>(
      mockA.acc,
      `
        const x: number = Number(delta);
        const r: bigint = await VirtualAlloc(0, x, 0x3000, 0x40);
        return Number(r) + x;
      `,
      { params: ['delta'] },
    );

    assert.equal(await compiled(mockA.acc, 10), 0x1234 + 10);
    assert.equal(await compiled(mockB.acc, 20), 0x1234 + 20);
    assert.equal(mockA.calls[0]?.args[1], 10);
    assert.equal(mockB.calls[0]?.args[1], 20);
  });
});
