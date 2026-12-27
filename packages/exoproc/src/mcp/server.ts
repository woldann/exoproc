import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  PluginHost,
  loadConfiguredPlugins,
  loadPluginFromSource,
  resolveConfiguredPlugins,
  type ExoprocMcpRegistrar,
  type ExoprocPlugin,
} from 'exoproc-plugin-sdk';
import pkg from '../../package.json' with { type: 'json' };

export const textResponse = (data: unknown) => ({
  content: [
    {
      type: 'text' as const,
      text:
        typeof data === 'string'
          ? data
          : JSON.stringify(
              data,
              (_k, v) => (typeof v === 'bigint' ? `0x${v.toString(16)}` : v),
              2,
            ),
    },
  ],
});

/**
 * Formats screenshot results as native MCP `image` content + lightweight metadata text,
 * so vision-capable AI agents can see the screen directly without base64 JSON token bloat.
 */
export const imageResponse = (res: {
  success: boolean;
  width?: number;
  height?: number;
  filePath?: string;
  base64?: string;
  mimeType?: string;
}) => {
  const content: Array<
    | { type: 'image'; data: string; mimeType: string }
    | { type: 'text'; text: string }
  > = [];

  if (res.success && res.base64) {
    content.push({
      type: 'image',
      data: res.base64,
      mimeType: res.mimeType ?? 'image/png',
    });
  }

  content.push({
    type: 'text',
    text: JSON.stringify(
      {
        success: res.success,
        width: res.width,
        height: res.height,
        ...(res.filePath ? { filePath: res.filePath } : {}),
      },
      null,
      2,
    ),
  });

  return { content };
};

const CORE_MCP_INSTRUCTIONS = [
  'EXOPROC CORE & PLUGIN RUNTIME BRIEFING:',
  'Exoproc is a modular native systems host with dynamic plugin loading (`exoproc-plugin-sdk`). Core exposes 21 native Windows x64 reverse engineering primitives; additional capabilities register dynamically via plugins.',
  'Notes: (1) `open_accessor` parks the hijacked target thread (often the UI thread) at a spin stub while attached, so external synchronous `SendMessageW` calls to that window will block until `close_accessor` — use `execute_code` (runs on the hijacked thread) or async `PostMessageW`. (2) Both `execute_code` and `execute_local_code` run Win32 calls asynchronously: use `await` when reading return values. (3) In `hook_install` JS handlers, `args[]` and `callOriginal(...)` are `BigInt` values.',
];

export interface CreateMcpServerOptions {
  /** Explicit plugin list. When omitted, defaults to `getBundledPlugins()` (empty core). */
  plugins?: ExoprocPlugin[];
  /** Optional pre-initialized `PluginHost`. */
  host?: PluginHost;
}

/**
 * Host service map exposed to plugins via `ctx.getService('exoproc.core')` so
 * external plugins can call native core primitives even inside a compiled Bun
 * AOT binary with zero external package imports.
 */
export function createCoreServices() {
  return {
    session: () => import('./tools/session.js'),
    process: () => import('./tools/process.js'),
    desktop: () => import('./tools/desktop.js'),
    memory: () => import('./tools/memory.js'),
    hooks: () => import('./tools/hooks.js'),
    nthread: () => import('./tools/nthread.js'),
    compile: () => import('./tools/compile.js'),
    execution: () => import('./tools/execution.js'),
  };
}

export function getBundledPlugins(): ExoprocPlugin[] {
  return [];
}

function buildServerWithHost(host: PluginHost): McpServer {
  const instructions: string[] = [...CORE_MCP_INSTRUCTIONS];
  for (const entry of host.getLoaded()) {
    if (entry.plugin.instructions?.length) {
      instructions.push(...entry.plugin.instructions);
    }
  }

  const server = new McpServer(
    {
      name: 'exoproc-mcp',
      version: pkg.version,
    },
    {
      capabilities: {
        tools: { listChanged: true },
      },
      instructions: instructions.join('\n'),
    },
  );

  const register = (
    name: string,
    description: string,
    schema: Record<string, z.ZodTypeAny>,
    handler: (args: any) => Promise<any> | any,
  ) => {
    (server as any).tool(name, description, schema, async (args: any) => {
      const res = await handler(args);
      return textResponse(res);
    });
  };

  const registerImage = (
    name: string,
    description: string,
    schema: Record<string, z.ZodTypeAny>,
    handler: (args: any) => Promise<any> | any,
  ) => {
    (server as any).tool(name, description, schema, async (args: any) => {
      const res = await handler(args);
      return imageResponse(res);
    });
  };

  const mcpRegistrar: ExoprocMcpRegistrar = {
    registerTool(def) {
      if (def.raw) {
        registerImage(def.name, def.description, def.schema, def.handler);
      } else {
        register(def.name, def.description, def.schema, def.handler);
      }
    },
    register,
    registerImage,
    addInstructions() {
      // Instructions are collected before constructing McpServer.
    },
  };

  host.registerMcp(mcpRegistrar);

  // =========================================================================
  // CORE — NATIVE WINDOWS x64 REVERSE ENGINEERING & INSTRUMENTATION MCP
  // =========================================================================

  // =========================================================================

  // 1. Process Discovery
  register(
    'list_processes',
    'List all running processes with their PID and executable name.',
    {},
    async () => {
      const { listProcesses } = await import('./tools/process.js');
      const processes = await listProcesses();
      return { count: processes.length, processes };
    },
  );

  register(
    'spawn_process',
    'Launch a process or executable application on the target system (e.g. "notepad.exe", "calc.exe", "cmd.exe"). Returns spawned process PID for immediate hooking, memory inspection, or UI automation.',
    {
      command: z
        .string()
        .optional()
        .describe(
          'Command or binary path to launch (e.g. "notepad.exe", "calc.exe")',
        ),
      executable: z
        .string()
        .optional()
        .describe('Alias for command (e.g. "notepad.exe")'),
      path: z
        .string()
        .optional()
        .describe('Alias for command (e.g. "notepad.exe")'),
      args: z
        .array(z.string())
        .optional()
        .describe('Optional command-line arguments'),
      detached: z
        .boolean()
        .optional()
        .describe(
          'Whether to run process detached in background (default: true)',
        ),
      cwd: z.string().optional().describe('Optional working directory'),
    },
    async (args) => {
      const { spawnProcess } = await import('./tools/process.js');
      return await spawnProcess(args);
    },
  );

  register(
    'execute_command',
    'Execute a shell command on the target system and capture stdout, stderr, and exit code.',
    {
      command: z
        .string()
        .describe(
          'Shell command to execute (e.g. "dir", "ipconfig", "echo test")',
        ),
      timeoutMs: z
        .number()
        .optional()
        .describe('Command execution timeout in milliseconds (default: 15000)'),
      cwd: z
        .string()
        .optional()
        .describe('Optional working directory for command execution'),
    },
    async (args) => {
      const { executeCommand } = await import('./tools/process.js');
      return await executeCommand(args);
    },
  );

  // 2. Accessor Session Lifecycle
  register(
    'open_accessor',
    'Open an accessor session attached to a target process (by PID). The MCP server supports at most ONE active accessor session at a time. Note: `IndirectNThreadHostAccessor` parks the hijacked thread (often the target UI thread) at its spin stub while open, so external synchronous `SendMessageW` calls to that window block until `close_accessor` — use `execute_code` or async `PostMessageW` while attached.',
    {
      pid: z
        .number()
        .describe(
          'Target process ID to attach to (use list_processes or list_windows to find PID)',
        ),
      sharedMemory: z
        .boolean()
        .optional()
        .describe(
          'Whether to use shared memory channel if available (default: false)',
        ),
      savePath: z
        .string()
        .optional()
        .describe(
          'Custom path to save the session JSON file (defaults to temp dir)',
        ),
      njava: z
        .union([z.boolean(), z.enum(['auto', 'stealth'])])
        .optional()
        .describe(
          'Deprecated: JVM attach moved to the standalone exoproc-java plugin.',
        ),
    },
    async (args) => {
      const { openAccessor } = await import('./tools/session.js');
      return await openAccessor(args as any);
    },
  );

  register(
    'close_accessor',
    'Close the currently active accessor session, restore target thread execution, and clean up session files. Removes installed hooks by default; pass `keepHooks: true` to unpark/release the target thread while leaving native detours (persistent even after host exit) or JS hooks (live while host runs) active.',
    {
      session: z
        .union([z.string(), z.number()])
        .optional()
        .describe(
          'Optional session identifier or PID (defaults to currently active session)',
        ),
      keepHooks: z
        .boolean()
        .optional()
        .describe(
          'If true, restore target thread execution without removing installed hooks (lets user interact with the live UI/game while hooks fire).',
        ),
    },
    async (args) => {
      const { closeAccessor } = await import('./tools/session.js');
      return await closeAccessor(args);
    },
  );

  // 3. Memory Inspection & Manipulation
  register(
    'read_memory',
    'Read memory bytes, ASCII, uint32, and uint64 from target process at specified virtual address.',
    {
      session: z
        .union([z.string(), z.number()])
        .optional()
        .describe(
          'Optional active accessor sessionId, session file path, or PID (defaults to active session)',
        ),
      address: z
        .string()
        .describe('Virtual address in hex (e.g. "0x7ff7a1230000")'),
      size: z.number().describe('Number of bytes to read'),
    },
    async (args) => {
      const { readMemory } = await import('./tools/memory.js');
      return await readMemory(args);
    },
  );

  register(
    'write_memory',
    'Write byte sequence to target process memory at specified virtual address.',
    {
      session: z
        .union([z.string(), z.number()])
        .optional()
        .describe(
          'Optional active accessor sessionId, session file path, or PID (defaults to active session)',
        ),
      address: z
        .string()
        .describe('Virtual address in hex (e.g. "0x7ff7a1230000")'),
      hex: z
        .string()
        .describe('Hex bytes to write (e.g. "90 90 90" or "909090")'),
    },
    async (args) => {
      const { writeMemory } = await import('./tools/memory.js');
      return await writeMemory(args);
    },
  );

  register(
    'scan_pattern',
    'Scan target process memory for an AOB / byte pattern with optional wildcards (e.g. "48 89 5c 24 ? 48 89") starting at `address` over `size` bytes.',
    {
      session: z
        .union([z.string(), z.number()])
        .optional()
        .describe(
          'Optional active accessor sessionId, session file path, or PID (defaults to active session)',
        ),
      pattern: z
        .string()
        .describe(
          'AOB pattern string with space-separated hex bytes and ? wildcards',
        ),
      address: z
        .string()
        .optional()
        .describe(
          'Start virtual address in hex (e.g. module base "0x7ff700000000", default: "0x10000")',
        ),
      size: z
        .number()
        .optional()
        .describe('Region size in bytes to scan (default: 0x1000000 / 16MB)'),
      maxMatches: z
        .number()
        .optional()
        .describe('Maximum matches to return (default: 100)'),
    },
    async (args) => {
      const { scanPattern } = await import('./tools/memory.js');
      return await scanPattern(args);
    },
  );

  register(
    'allocate_memory',
    'Allocate virtual memory inside target process.',
    {
      session: z
        .union([z.string(), z.number()])
        .optional()
        .describe(
          'Optional active accessor sessionId, session file path, or PID (defaults to active session)',
        ),
      size: z.number().describe('Size in bytes to allocate'),
      protect: z
        .number()
        .optional()
        .describe(
          'Memory protection flag (defaults to PAGE_EXECUTE_READWRITE)',
        ),
    },
    async (args) => {
      const { allocateMemory } = await import('./tools/memory.js');
      return await allocateMemory(args);
    },
  );

  // 4. Unified hooks (native detour + JS intercept/trace over NamedPipe)
  register(
    'list_hooks',
    'List all active hooks (native detours, JS intercepts, and trace hooks) including engine and hitCount.',
    {},
    async () => {
      const { listHooks } = await import('./tools/hooks.js');
      return listHooks();
    },
  );

  register(
    'hook_install',
    'Install a hook on a target function (hex address, bare Win32 name like "SendMessageA", or "module!Export"). Automatically detects mode from handler: hex/symbol -> native detour, JS async body -> live JS intercept over shared NamedPipe, omitted -> passive trace/spy mode. Auto-infers args/returns and owning DLL from win32-abi. Defaults to engine "minhook".',
    {
      session: z
        .union([z.string(), z.number()])
        .optional()
        .describe(
          'Active accessor sessionId, PID, or session file path (defaults to active session)',
        ),
      targetAddress: z
        .string()
        .describe(
          'Target function hex address, bare Win32 name (e.g. "SendMessageA"), or "module!Export" (e.g. "user32.dll!SendMessageW")',
        ),
      handler: z
        .string()
        .optional()
        .describe(
          'Native detour address/symbol (e.g. "0xba1f650070" or "kernel32.dll!GetCurrentThreadId") OR JS async function body with { args, tid, hookId, memory, callOriginal, state } plus full Win32 runner scope (structs like MSG/RECT/POINT, defines, read/write/alloc/free/readString/writeString, Win32 APIs) bound to a persistent per-thread LockableMiddlewareAccessor(IndirectPipeCallHostAccessor). `args[]` and `await callOriginal(...args)` are `BigInt` values (e.g. `return orig + 1000n` or `Number(orig) + 1000`). Omit for passive trace mode.',
        ),
      engine: z
        .enum(['minhook'])
        .optional()
        .default('minhook')
        .describe(
          'Underlying detour hook engine to use (defaults to "minhook").',
        ),
      args: z
        .array(z.string())
        .optional()
        .describe(
          'Optional argument C types for JS/trace modes (auto-inferred from win32-abi when omitted).',
        ),
      returns: z
        .string()
        .optional()
        .describe(
          'Optional return C type for JS/trace modes (auto-inferred from win32-abi when omitted).',
        ),
      maxEvents: z
        .number()
        .int()
        .min(1)
        .max(2000)
        .optional()
        .describe(
          'Max hit events kept in the ring buffer for JS/trace modes (default 200).',
        ),
    },
    async (args) => {
      const { installHook } = await import('./tools/hooks.js');
      return await installHook(args);
    },
  );

  register(
    'hook_events',
    'Read recent hit events captured by active JS intercept or trace hooks from their ring buffers.',
    {
      targetAddress: z
        .string()
        .optional()
        .describe('Optional filter by target hex address or symbol'),
      hookId: z.number().int().optional().describe('Optional filter by hookId'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .optional()
        .describe('Maximum number of events to return (default 50).'),
      clear: z
        .boolean()
        .optional()
        .describe('Clear matched events after reading (default false).'),
    },
    async (args) => {
      const { getHookEvents } = await import('./tools/hooks.js');
      return getHookEvents(args);
    },
  );

  register(
    'hook_remove',
    'Remove any active hook (native detour, JS intercept, or trace) and restore the target function prologue.',
    {
      session: z
        .union([z.string(), z.number()])
        .optional()
        .describe(
          'Active accessor sessionId, PID, or session file path (defaults to active session)',
        ),
      targetAddress: z
        .string()
        .describe(
          'Target function hex address or symbol (e.g. "SendMessageW" or "user32.dll!SendMessageW")',
        ),
    },
    async (args) => {
      const { removeHook } = await import('./tools/hooks.js');
      return await removeHook(args);
    },
  );

  // 5. Remote Call & Scripting
  register(
    'call',
    'Execute a function call inside the active target process session via its accessor (e.g. redirecting a live thread without CreateRemoteThread).',
    {
      session: z
        .union([z.string(), z.number()])
        .optional()
        .describe(
          'Optional active sessionId, PID, or session file path (defaults to active session)',
        ),
      pid: z
        .number()
        .optional()
        .describe('Optional target process ID (alias for session)'),
      address: z
        .union([z.string(), z.number()])
        .optional()
        .describe(
          'Target function virtual address, "module.dll!FuncName", or exported symbol name (e.g. "GetCurrentProcessId")',
        ),
      moduleName: z
        .string()
        .optional()
        .describe(
          'Optional system DLL name (e.g. "kernel32.dll", "user32.dll")',
        ),
      functionName: z
        .string()
        .optional()
        .describe(
          'Optional exported function name (e.g. "GetCurrentProcessId")',
        ),
      threadId: z
        .number()
        .optional()
        .describe('Optional expected redirected thread ID verification'),
      args: z
        .array(z.union([z.number(), z.string()]))
        .optional()
        .describe('Call arguments (pointers, integers, floats, strings)'),
      argTypes: z
        .array(z.string())
        .optional()
        .describe(
          'Optional explicit C-ABI argument types (e.g. ["ptr", "i32", "cstring"])',
        ),
      returnType: z
        .string()
        .optional()
        .describe('Return type (default: "ptr")'),
    },
    async (args) => {
      const { nthreadCall } = await import('./tools/nthread.js');
      return await nthreadCall(args);
    },
  );

  register(
    'execute_code',
    'Execute JavaScript/TypeScript code inside the currently active target process session (must call open_accessor first). All Win32 `#define` constants, structs (`RECT`, `POINT`, `SIZE`, `MSG`, `WNDCLASSEXW`, `MEMORY_BASIC_INFORMATION`), macros (`RGB`, `LOWORD`, `HIWORD`, `MAKELPARAM`, `TEXT`, `L`), Win32 functions, target identifiers (`PID`, `TID`, `HWND`, `EDIT_HWND`, `WINDOWS`), `pumpMessages`, and `memory` are globally in scope. Remote Win32 and memory calls run asynchronously (non-blocking) — use `await` when consuming their return values (e.g. `await SendMessageW(...)`). Use JS/TS syntax (e.g. `BigInt(0x100ca)` instead of C casts).',
    {
      session: z
        .union([z.string(), z.number()])
        .optional()
        .describe(
          'Optional active sessionId or PID (defaults to the currently active session)',
        ),
      pid: z
        .number()
        .optional()
        .describe('Optional target process ID (alias for session)'),
      target: z
        .union([z.string(), z.number()])
        .optional()
        .describe(
          'Optional target process PID or sessionId (alias for session)',
        ),
      code: z
        .string()
        .describe('C-style Win32 / TypeScript code body to execute'),
      unicode: z
        .boolean()
        .optional()
        .describe(
          'Prefer Unicode (W) over ANSI (A) for dual functions (default: true)',
        ),
      timeoutMs: z
        .number()
        .optional()
        .describe('Execution timeout in milliseconds (default: 15000)'),
    },
    async (args) => {
      const { executeCode } = await import('./tools/execution.js');
      return await executeCode(args);
    },
  );

  register(
    'execute_local_code',
    'Execute JavaScript/TypeScript code locally using `WorkerLocalAccessor` with all Win32 constants, structs, macros, and API functions globally in scope. Native calls run asynchronously on a dedicated OS worker thread (`await SendMessageW(...)`, `await Sleep(...)`), so blocking calls cannot freeze the host process or deadlock active hooks and `timeoutMs` resets hung calls. While an accessor session is open on a target GUI process, its UI thread is parked — avoid synchronous `SendMessageW` to that window from `execute_local_code` (use `execute_code` or `PostMessageW`). Use JS/TS syntax (e.g. `BigInt(0x100ca)` instead of C casts).',
    {
      code: z
        .string()
        .describe('C-style Win32 / TypeScript code body to evaluate locally'),
      unicode: z
        .boolean()
        .optional()
        .describe(
          'Prefer Unicode (W) over ANSI (A) for dual functions (default: true)',
        ),
      timeoutMs: z
        .number()
        .optional()
        .describe('Execution timeout in milliseconds (default: 15000)'),
    },
    async (args) => {
      const { executeLocalCode } = await import('./tools/execution.js');
      return await executeLocalCode(args);
    },
  );

  // 6. C Compilation & Disassembly
  register(
    'disassemble',
    'Disassemble x86_64 machine code bytes into instructions with mnemonics, operands, and offsets.',
    {
      bytesHex: z
        .string()
        .describe('Hex string of machine code bytes to disassemble'),
      address: z
        .string()
        .optional()
        .describe('Base virtual address (default: "0x1000")'),
    },
    async (args) => {
      const { disassembleBytes } = await import('./tools/compile.js');
      return await disassembleBytes(args);
    },
  );

  const compileCSchema = {
    code: z
      .string()
      .describe(
        'C source code to compile into standalone x86_64 machine code / shellcode.',
      ),
    returns: z
      .string()
      .optional()
      .describe(
        'Return type (e.g. "int", "void", "ptr", "u64", "i32", default: "int")',
      ),
    args: z
      .array(z.string())
      .optional()
      .describe('Argument types list (e.g. ["int", "ptr"], default: [])'),
    preamble: z
      .string()
      .optional()
      .describe('Optional C preamble (headers, defines, struct declarations)'),
    disassemble: z
      .boolean()
      .optional()
      .describe(
        'Whether to disassemble resulting machine code with Capstone (default: true)',
      ),
    baseAddress: z
      .string()
      .optional()
      .describe('Base virtual address for disassembly (default: "0x1000")'),
    entry: z
      .string()
      .optional()
      .describe('Entry function name if multiple functions are defined'),
    inject: z
      .boolean()
      .optional()
      .describe(
        'If true and an active session is open, allocates and writes compiled shellcode into target process memory (default: false)',
      ),
    session: z
      .string()
      .optional()
      .describe(
        'Target accessor session ID for injection (defaults to active session)',
      ),
  };

  register(
    'compile_c',
    'Compile C source code into relocatable x86_64 machine code / shellcode bytes using TinyCC JIT compiler, with automatic Win32 symbol resolution and optional Capstone disassembly.',
    compileCSchema,
    async (args) => {
      const { compileC } = await import('./tools/compile.js');
      return await compileC(args);
    },
  );

  register(
    'compile_shellcode',
    'Compile C source code into relocatable x86_64 shellcode / machine code bytes using TinyCC JIT compiler, with automatic Win32 symbol resolution and optional Capstone disassembly.',
    compileCSchema,
    async (args) => {
      const { compileC } = await import('./tools/compile.js');
      return await compileC(args);
    },
  );

  // 8. Desktop Window Management & Native MCP Image Screenshots
  register(
    'list_windows',
    'List top-level windows on the desktop with HWND, inner editHwnd (if any), title, process ID, thread ID, className, and coordinates.',
    {
      processFilter: z
        .string()
        .optional()
        .describe(
          'Optional substring filter by window title or className (e.g. "notepad")',
        ),
      includeSystemWindows: z
        .boolean()
        .optional()
        .describe('Include hidden system IME windows (default: false)'),
    },
    async (args) => {
      const { listWindows } = await import('./tools/desktop.js');
      const windows = await listWindows(args);
      return {
        count: windows.length,
        windows,
      };
    },
  );

  registerImage(
    'take_screenshot',
    'Capture a PNG screenshot of the desktop or a specific target window (by PID, HWND, or title) and return it as a native MCP image block. Only writes to disk when outputPath/savePath is explicitly specified.',
    {
      pid: z
        .number()
        .optional()
        .describe('Optional target process ID to capture window of'),
      hwnd: z.string().optional().describe('Optional window HWND to capture'),
      title: z
        .string()
        .optional()
        .describe('Optional window title / className substring to capture'),
      outputPath: z
        .string()
        .optional()
        .describe('Optional local file path to save PNG image to'),
      savePath: z
        .string()
        .optional()
        .describe(
          'Alias for outputPath: optional local file path to save PNG image to',
        ),
    },
    async (args) => {
      const { takeScreenshot } = await import('./tools/desktop.js');
      return await takeScreenshot({
        ...args,
        outputPath: args.outputPath ?? args.savePath,
      });
    },
  );

  return server;
}

export function createMcpServer(
  options: CreateMcpServerOptions = {},
): McpServer {
  if (options.host) {
    return buildServerWithHost(options.host);
  }
  const host = new PluginHost({
    hostVersion: pkg.version,
    services: { 'exoproc.core': createCoreServices() },
  });
  host.initializeSync(options.plugins ?? getBundledPlugins());
  return buildServerWithHost(host);
}

/**
 * Async factory that initializes bundled + user-configured external plugins
 * from `~/.config/exoproc/plugins.json` / `.exoproc/plugins.json` and
 * optional `--plugin <source>` flags.
 */
export async function createMcpServerAsync(
  options: {
    plugins?: ExoprocPlugin[];
    loadConfigured?: boolean;
    extraPluginSources?: string[];
    cwd?: string;
  } = {},
): Promise<{ server: McpServer; host: PluginHost }> {
  const host = new PluginHost({
    hostVersion: pkg.version,
    services: { 'exoproc.core': createCoreServices() },
  });
  const basePlugins = options.plugins ?? getBundledPlugins();
  const byName = new Map<string, ExoprocPlugin>();
  for (const p of basePlugins) byName.set(p.name, p);

  const disabledNames = new Set<string>();
  const sources = new Map<string, string>();
  if (options.loadConfigured) {
    const entries = resolveConfiguredPlugins({ cwd: options.cwd });
    const loaded = await loadConfiguredPlugins(entries);
    for (const d of loaded.disabledNames) {
      disabledNames.add(d);
      byName.delete(d);
    }
    for (const p of loaded.plugins) {
      byName.set(p.name, p);
      const src = loaded.sources.get(p.name);
      if (src) sources.set(p.name, src);
    }
  }
  for (const src of options.extraPluginSources ?? []) {
    const p = await loadPluginFromSource(src);
    byName.set(p.name, p);
    sources.set(p.name, src);
  }

  await host.initialize(Array.from(byName.values()), {
    disabledNames,
    sources,
  });
  const server = buildServerWithHost(host);
  return { server, host };
}
