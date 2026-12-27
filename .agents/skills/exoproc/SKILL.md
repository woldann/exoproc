---
name: exoproc
description: >-
  Native Windows x64 reverse engineering and live process instrumentation (nthread thread hijacking, minhook 5-byte trampoline detours, memory R/W, AOB pattern scanning, TinyCC C-to-shellcode JIT, Capstone disassembly, desktop window listing and vision screenshots) via the Exoproc MCP Server.
---

# Exoproc MCP Server Guide

Exoproc exposes **20 core native Windows x64 reverse engineering MCP tools**, plus any additional tools registered by user-installed plugins (`exoproc plugin`).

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
| Redirect a function prologue                      | `minhook_install` (`targetAddress`, `detourAddress`) |
| Inspect machine code instructions                 | `disassemble` (always pass `bytesHex`)               |
| Visually verify a window or desktop               | `take_screenshot` (returns native MCP image)         |

## Core Tool Reference & Exact Parameters (20 Tools)

- **Process & Shell**
  - `list_processes` — list running processes (`pid`, name).
  - `spawn_process` — launch an executable and return its `pid`.
  - `execute_command` — run a shell command and capture stdout, stderr, exit code.
- **Session Lifecycle**
  - `open_accessor({ pid, sharedMemory?, savePath? })` — attach to a target process via `nthread` hijacking.
  - `close_accessor({ session? })` — restore target thread execution & hooks and remove the session file.
- **Memory**
  - `read_memory({ address, size, session? })` — returns hex bytes, ASCII, `uint32`, and `uint64` (`address` in hex, e.g. `"0x7ff7a1230000"`).
  - `write_memory({ address, hex, session? })` — parameter is `hex` (e.g. `"90 90 90"` or `"909090"`), not `bytes` or `data`.
  - `scan_pattern({ pattern, address?, size?, maxMatches?, session? })` — AOB scan supporting `?`, `??`, `x`, and `xx` wildcards (uses the longest contiguous literal run as anchor and verifies full mask). Defaults to `address: "0x10000"`, `size: 0x1000000` (16 MB), so always pass the module base `address` and `size` for x64 binaries (`0x7ff7...`).
  - `allocate_memory({ size, protect?, session? })` — allocate virtual memory (defaults to `PAGE_EXECUTE_READWRITE`).
- **Function Detours (MinHook)**
  - `minhook_install({ targetAddress, detourAddress, session? })` — 5-byte relative JMP trampoline detour (automatic 14-byte far relay when >2 GB away). Both `targetAddress` and `detourAddress` accept hex addresses or symbols (e.g. `"user32.dll!SendMessageW"`).
  - `minhook_remove({ targetAddress, session? })` — remove hook and restore original prologue (accepts hex address or `"module!Export"` symbol).
  - `list_hooks` — list all active MinHook instances.
- **Thread Hijacking & Win32 Scripting**
  - `call({ address?, moduleName?, functionName?, args?, argTypes?, returnType?, threadId?, session? })` — call a target function through the active accessor (e.g. on a hijacked thread, no `CreateRemoteThread`). Accepts `"kernel32.dll!GetCurrentProcessId"` or separate `moduleName`/`functionName`.
  - `execute_code({ code, unicode?, timeoutMs?, session? })` — execute JavaScript/TypeScript (AsyncFunction — use `BigInt(0x...)` instead of C casts) in the active session. Preloaded globals: Win32 `#define`s, structs (`RECT`, `POINT`, `SIZE`, `MSG`, `WNDCLASSEXW`, `MEMORY_BASIC_INFORMATION`), macros (`RGB`, `LOWORD`, `HIWORD`, `MAKELPARAM`, `TEXT`, `L`), Win32 APIs, `PID`, `TID`, `HWND`, `EDIT_HWND`, `WINDOWS`, `pumpMessages`, and `memory`.
  - `execute_local_code({ code, unicode?, timeoutMs? })` — same Win32 environment locally without opening a session.
- **C-to-Shellcode JIT & Disassembly**
  - `compile_c` / `compile_shellcode({ code, returns?, args?, preamble?, disassemble?, baseAddress?, entry?, inject?, session? })` — compile C to x86_64 machine code via TinyCC with automatic Win32 symbol resolution and Capstone disassembly (`disassemble: true` by default). Set `inject: true` to allocate and write directly into the active session in one step.
  - `disassemble({ bytesHex, address? })` — parameter is `bytesHex` (not `hex` or `bytes`). Default `address` is `"0x1000"`. Returns `{ address, mnemonic, opStr, bytes }` per instruction.
- **Desktop Inspection**
  - `list_windows({ processFilter?, includeSystemWindows? })` — returns top-level windows with `hwnd`, inner `editHwnd` (when present), `title`, `pid`, `tid`, `className`, and `rect`.
  - `take_screenshot({ pid?, hwnd?, title?, outputPath?, savePath? })` — returns a native PNG image block. Only writes to disk when `outputPath` / `savePath` is explicitly provided.

## Typical Safe Hook Workflow

1. `open_accessor({ pid })`
2. Inspect prologue with `read_memory` → `disassemble({ bytesHex, address })`
3. Compile detour with `compile_c({ code, inject: true })` to get `detourAddress`
4. `minhook_install({ targetAddress, detourAddress })`
5. Verify behavior (e.g. `call` or `take_screenshot`), then `minhook_remove({ targetAddress })` and `close_accessor({})`

## Notes

- When installed, optional plugins extend the MCP server and can sync their own `SKILL.md` guides via `exoproc setup --skill-only`.
