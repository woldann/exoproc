---
name: exoproc
description: >-
  Native Windows x64 reverse engineering and live process instrumentation (nthread thread hijacking, minhook 5-byte trampoline detours, memory R/W, AOB pattern scanning, TinyCC C-to-shellcode JIT, Capstone disassembly, desktop window listing and vision screenshots) via the Exoproc MCP Server.
---

# Exoproc MCP Server Guide

Exoproc exposes **21 core native Windows x64 reverse engineering MCP tools**, plus any additional tools registered by user-installed plugins (`exoproc plugin`).

> **Guideline:** Use Exoproc MCP tools directly when interacting with a live Windows process. Do not browse the Exoproc source repository unless asked to modify Exoproc itself.

## Required Session Lifecycle

```text
1. list_processes / list_windows  --> Find target PID (and HWND / editHwnd)
2. open_accessor({ pid })         --> Open the single active accessor session
3. inspect / hook / execute       --> Run tools against the active session
4. close_accessor({})             --> Restore threads & hooks, clean up session
```

Only **one** remote accessor session is active at a time. Always call `close_accessor({})` when finished or before attaching to another PID.

## Choosing the Right Tool

| Goal                                              | Best Tool                                            |
| ------------------------------------------------- | ---------------------------------------------------- |
| Quick bytes / ASCII / integer inspection or patch | `read_memory`, `write_memory`                        |
| Find a signature in a module                      | `scan_pattern` (pass module base `address` & `size`) |
| Call one exported Win32 function in target        | `call` (`address: "module.dll!FuncName"`)            |
| Run Win32 UI / memory script in target            | `execute_code`                                       |
| Run Win32 script in local runner (no attach)      | `execute_local_code`                                 |
| Inject custom C logic / detour body               | `compile_c` / `compile_shellcode` (`inject: true`)   |
| Redirect a function or intercept it in JS         | `hook_install` (`targetAddress`, optional `handler`) |
| Inspect machine code instructions                 | `disassemble` (always pass `bytesHex`)               |
| Visually verify a window or desktop               | `take_screenshot` (returns native MCP image)         |

## Core Tool Reference & Exact Parameters (21 Tools)

- **Process & Shell**
  - `list_processes` — list running processes (`pid`, name).
  - `spawn_process` — launch an executable and return its `pid`.
  - `execute_command` — run a shell command and capture stdout, stderr, exit code.
- **Session Lifecycle**
  - `open_accessor({ pid, sharedMemory?, savePath? })` — attach to a target process via `nthread` hijacking. While open, the hijacked thread (often the target UI thread) is parked at a spin stub, so external synchronous `SendMessageW` calls to that window block until `close_accessor` (use `execute_code` or async `PostMessageW` while attached).
  - `close_accessor({ session?, keepHooks? })` — restore target thread execution and remove the session file. Removes hooks by default; pass `keepHooks: true` to release the UI thread while keeping native detours (work even after host exit) or JS hooks (work while host runs) active.
- **Memory**
  - `read_memory({ address, size, session? })` — returns hex bytes, ASCII, `uint32`, and `uint64` (`address` in hex, e.g. `"0x7ff7a1230000"`).
  - `write_memory({ address, hex, session? })` — parameter is `hex` (e.g. `"90 90 90"` or `"909090"`), not `bytes` or `data`.
  - `scan_pattern({ pattern, address?, size?, maxMatches?, session? })` — AOB scan supporting `?`, `??`, `x`, and `xx` wildcards (uses the longest contiguous literal run as anchor and verifies full mask). Defaults to `address: "0x10000"`, `size: 0x1000000` (16 MB), so always pass the module base `address` and `size` for x64 binaries (`0x7ff7...`).
  - `allocate_memory({ size, protect?, session? })` — allocate virtual memory (defaults to `PAGE_EXECUTE_READWRITE`).
- **Function Hooks (Native Detour & JS Intercept/Trace)**
  - `hook_install({ targetAddress, handler?, engine?, args?, returns?, maxEvents?, session? })` — unified hook installer (`engine` defaults to `"minhook"`). Mode is auto-detected from `handler`:
    - Hex address (`"0x..."`), `"module!Export"`, or bare Win32 symbol → direct native detour (zero pipe overhead).
    - JS/TS async body (compiled once via `compileScript()` + `Bun.Transpiler`, with `{ args, tid, hookId, memory, callOriginal, state }` + full `bun-xffi` Win32 scope: `#define`s, structs like `MSG`/`RECT`/`POINT`, macros, `read`, `write`, `alloc`, `free`, `readString`, `writeString`, and Win32 APIs) → live JS intercept over shared `exoproc-thunks` NamedPipe (64 B stub per additional hook). Each hooked thread gets one persistent `LockableMiddlewareAccessor(IndirectPipeCallHostAccessor)` (unlocked during callback, locked on resume — zero `nthread` hijack inside hooks). **`args[]` and `await callOriginal(...args)` are `BigInt` values** (use `orig + 1000n` or `Number(orig) + 1000`; `state` persists across hits on the same hook).
    - Omitted → passive `trace` mode (logs hits to ring buffer & calls original).
    - Target accepts hex addresses, bare Win32 names (`"SendMessageA"`), or `"module!Export"`; `win32-abi` auto-infers both `args`/`returns` and the owning DLL (even if mis-qualified like `"kernel32!SendMessageA"`).
  - `hook_events({ targetAddress?, hookId?, limit?, clear? })` — read recent hits captured by active JS/trace hooks.
  - `hook_remove({ targetAddress, session? })` — remove any active hook (native, JS intercept, or trace) and restore original prologue.
  - `list_hooks` — list all active hooks with `kind`, `engine`, `trampoline`, and `hitCount`.
- **Thread Hijacking & Win32 Scripting**
  - `call({ address?, moduleName?, functionName?, args?, argTypes?, returnType?, threadId?, session? })` — call a target function through the active accessor (e.g. on a hijacked thread, no `CreateRemoteThread`). Accepts `"kernel32.dll!GetCurrentProcessId"` or separate `moduleName`/`functionName`.
  - `execute_code({ code, unicode?, timeoutMs?, session? })` — execute JavaScript/TypeScript in the active session (explicit bound `scope`, zero `AsyncLocalStorage`; snippets containing `import` run as isolated ES modules via `Bun.plugin` supporting `exoproc:win32` / `exoproc:scope`, `bun-winapi`, `zod`, and `.c` imports — otherwise compiled via `compileScript()` / `AsyncFunction`, so use `BigInt(0x...)` instead of C casts). Remote Win32 and memory calls are **async** (use `await`, e.g. `await SendMessageW(...)`). Preloaded globals: Win32 `#define`s, structs (`RECT`, `POINT`, `SIZE`, `MSG`, `WNDCLASSEXW`, `MEMORY_BASIC_INFORMATION`), macros (`RGB`, `LOWORD`, `HIWORD`, `MAKELPARAM`, `TEXT`, `L`), Win32 APIs, `PID`, `TID`, `HWND`, `EDIT_HWND`, `WINDOWS`, `pumpMessages`, and `memory`.
  - `execute_local_code({ code, unicode?, timeoutMs? })` — same Win32 environment locally via `WorkerLocalAccessor` (native calls run asynchronously on a dedicated OS worker thread — use `await`, e.g. `await Sleep(100)`). Avoid synchronous `SendMessageW` to a parked target UI window while a session is open (use `execute_code` or `PostMessageW`).
- **C-to-Shellcode JIT & Disassembly**
  - `compile_c` / `compile_shellcode({ code, returns?, args?, preamble?, disassemble?, baseAddress?, entry?, inject?, session? })` — compile C to x86_64 machine code via TinyCC with automatic Win32 symbol resolution and Capstone disassembly (`disassemble: true` by default). Set `inject: true` to allocate and write directly into the active session in one step.
  - `disassemble({ bytesHex, address? })` — parameter is `bytesHex` (not `hex` or `bytes`). Default `address` is `"0x1000"`. Returns `{ address, mnemonic, opStr, bytes }` per instruction.
- **Desktop Inspection**
  - `list_windows({ processFilter?, includeSystemWindows? })` — returns top-level windows with `hwnd`, inner `editHwnd` (when present), `title`, `pid`, `tid`, `className`, and `rect`.
  - `take_screenshot({ pid?, hwnd?, title?, outputPath?, savePath? })` — returns a native PNG image block. Only writes to disk when `outputPath` / `savePath` is explicitly provided.

## Typical Safe Hook Workflow

1. `open_accessor({ pid })`
2. Inspect prologue with `read_memory` → `disassemble({ bytesHex, address })`
3. Compile detour with `compile_c({ code, inject: true })` (or write a JS handler)
4. `hook_install({ targetAddress, handler })` (address/symbol or JS body; omit for trace)
5. Verify behavior (e.g. `call`, `hook_events`, or `take_screenshot`), then `hook_remove({ targetAddress })` and `close_accessor({})`

## Notes

- When installed, optional plugins (including zero-build single `.ts` files via `Bun.plugin` host module injection) extend the MCP server and can sync their own `SKILL.md` guides via `exoproc setup --skill-only`.
