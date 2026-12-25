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
1. list_processes / list_windows  --> Find target PID
2. open_accessor({ pid })         --> Open the single active accessor session
3. execute_code / read_memory /
   scan_pattern / minhook_install --> Inspect or instrument target process
4. close_accessor({})             --> Restore hooks/threads and clean up session
```

## Core Tool Reference (20 Tools)

- **Process & Shell:** `list_processes`, `spawn_process`, `execute_command`
- **Session Lifecycle:** `open_accessor`, `close_accessor`
- **Memory:** `read_memory`, `write_memory`, `scan_pattern` (`pattern`, `address?`, `size?`), `allocate_memory`
- **Function Detours (MinHook):** `minhook_install` (`targetAddress`, `detourAddress`), `minhook_remove`, `list_hooks`
- **Thread Hijacking & Win32 Scripting:** `nthread_call`, `execute_code`, `execute_local_code`
- **C-to-Shellcode JIT & Disassembly:** `compile_c`, `compile_shellcode`, `disassemble`
- **Desktop Inspection:** `list_windows`, `take_screenshot` (returns native MCP image)

## Notes

- Only one remote accessor session is active at a time; always call `close_accessor({})` when finished or before attaching to another PID.
- Prefer `read_memory`, `write_memory`, and `scan_pattern` for quick inspections; use `compile_c` / `compile_shellcode` and `minhook_install` for custom injected logic and detours.
- When installed, optional plugins extend the MCP server and can sync their own `SKILL.md` guides via `exoproc setup --skill-only`.
