<div align="center">

# Exoproc

### Native Windows x64 Reverse Engineering & AI MCP Toolkit

**One standalone executable (`exoproc.exe`) that connects AI agents directly to live Windows x64 processes — memory R/W, pattern scanning, MinHook detours & live JS hooks, thread hijacking (`nthread`), NamedPipe call loops (`exoproc-thunks`), TinyCC JIT, Capstone disassembly, and screenshots.**

[![Bun](https://img.shields.io/badge/runtime-Bun_1.5.0+-fbf0df?style=flat-square&logo=bun&logoColor=14151a)](https://bun.sh)
[![MCP](https://img.shields.io/badge/MCP-21_core_tools-5c4ee5?style=flat-square)](server.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](LICENSE)
[![Platform](https://img.shields.io/badge/target-Windows_x64-0078d6?style=flat-square&logo=windows&logoColor=white)](#requirements)

[Quick start](#quick-start) · [Tools](#mcp-tools) · [Benchmarks](#benchmarks) · [Packages](#packages) · [CLI](#cli) · [Agents](#supported-ai-agents)

</div>

---

## Quick start

Download `exoproc.exe` from [GitHub Releases](https://github.com/woldann/exoproc/releases) and run:

```bash
exoproc.exe setup --yes
```

This detects your installed AI agents, registers Exoproc's MCP server, and configures agent instructions. Restart your AI agent and you're ready to go.

### Requirements

- **Windows x64** for live process instrumentation and desktop capture.
- No Node.js or Bun installation required when using `exoproc.exe`.

---

## Supported AI Agents

`exoproc setup` automatically detects, backs up, and configures:

- **Claude Code**
- **Cursor**
- **Windsurf**
- **Claude Desktop**
- **Antigravity / Gemini**
- **VS Code Cline**
- **OpenCode**
- **Zed**

---

## MCP Tools

| Category         | Tools                                                            |
| :--------------- | :--------------------------------------------------------------- |
| **Process**      | `list_processes`, `spawn_process`, `execute_command`             |
| **Session**      | `open_accessor`, `close_accessor`                                |
| **Memory**       | `read_memory`, `write_memory`, `scan_pattern`, `allocate_memory` |
| **Hooks**        | `hook_install`, `hook_remove`, `hook_events`, `list_hooks`       |
| **Execution**    | `call`, `execute_code`, `execute_local_code`                     |
| **JIT & Disasm** | `compile_c`, `compile_shellcode`, `disassemble`                  |
| **Desktop**      | `list_windows`, `take_screenshot`                                |

---

## Packages

Exoproc is a modular toolkit — use any package standalone without `exoproc` CLI/MCP or `exoproc-plugin-sdk`:

| Package              | Description                                                                       |
| :------------------- | :-------------------------------------------------------------------------------- |
| `bun-xffi`           | C-ABI type system, memory accessors, structs/unions, `cimport`, and TinyCC JIT    |
| `bun-winapi`         | Process, module, thread, handle, snapshot APIs, and abstract hook base classes    |
| `bun-nthread`        | x64 thread redirection without `CreateRemoteThread` (async/sync, hibernation)     |
| `exoproc-thunks`     | Deduplicated x64 thunk registry, gadget reuse, and NamedPipe call/hook bridges    |
| `bun-minhook`        | 5-byte relative `jmp` + relocated trampoline/detour engine with far-detour relays |
| `exoproc-accessors`  | Composite host/middleware stacks, indirect call redirectors, pipe loops, lockable |
| `exoproc-hooks`      | `DetourInterceptManager`, `InterceptDetourManager`, and hook capability adapters  |
| `exoproc-utils`      | Logger, OS cache, downloader, and transport-agnostic 9-byte wire protocol         |
| `bun-capstone`       | Capstone 4.0.2 x86_64 disassembler bindings (`bun-capstone-abi`)                  |
| `bun-nshm`           | Win32 shared memory transport & de-elevated process spawning                      |
| `exoproc-asm`        | Minimal x64 assembler & stub emitter                                              |
| `exoproc-utils`      | Central OS cache, verified deps downloader, and module-scoped address access map  |
| `exoproc-plugin-sdk` | Dependency-ordered plugin host, installer, and scaffolding                        |
| `exoproc`            | Standalone CLI, AOT binary (`exoproc.exe`), and 21-tool stdio MCP server          |

---

## CLI

```text
exoproc setup [--skill-only]       Configure AI agents
exoproc mcp                        Start the stdio MCP server
exoproc doctor                     Check environment & installed add-ons
exoproc plugin catalog             Browse add-ons
exoproc plugin install <source>    Install a plugin (GitHub, tarball, or path)
exoproc plugin update [name]       Update installed add-ons
exoproc plugin uninstall <name>    Remove an add-on
exoproc ps                         List running processes
exoproc windows                    List visible desktop windows
exoproc screenshot [path]          Capture a screenshot (PNG)
exoproc compile <code|file>        Compile C source to x86_64 shellcode
exoproc exec <code>                Execute a Win32 snippet (--pid <pid>)
exoproc run <script.ts>            Run an automation script
```

---

## Benchmarks

Measured with AOT `exoproc.exe bench` (loaded via [scripts/bench-plugin.ts](scripts/bench-plugin.ts) through `Bun.plugin` host modules) on **Windows 10 x64 (QEMU VM)** — reproduce with `bun run bench` ([scripts/bench.ts](scripts/bench.ts)):

| Metric                                                            |                                                                    Result |
| :---------------------------------------------------------------- | ------------------------------------------------------------------------: |
| Extra DLLs / JS runtime in target                                 |                                                                     **0** |
| Target RAM delta (attach)                                         |                                              **+8 KB WS / +0 KB Private** |
| Target RAM delta (with active `jshook`)                           |                                           **+112 KB WS / +92 KB Private** |
| Host RAM baseline (WS)                                            |                                                               **36.6 MB** |
| `ThunkRegistry` (1 hook / 2 hooks)                                |                                **1,336 B / 1,400 B** (+64 B for 2nd hook) |
| Attach latency (`Sleep(1)` thread, p50 / p95)                     |                                                        **14.4 / 18.3 ms** |
| Memory Read (`8 B` / `64 B` / `4 KB`, p50)                        |                                                    **2.2 / 2.2 / 3.7 µs** |
| Memory Write (`8 B` / `64 B` / `4 KB`, p50)                       |                                                    **2.8 / 2.8 / 3.3 µs** |
| `jshook` NamedPipe callback (p50 / p95)                           |                                                        **29.7 / 57.2 µs** |
| Remote `GetCurrentProcessId` (`CRT` / `NThread` / `PipeCallLoop`) | 0.109 / 0.100 / **0.015 ms** (**6.55×** vs `NThread`, **7.13×** vs `CRT`) |
| `PipeCallLoop` initialization                                     |                                                               **33.6 ms** |
| 100k Native C detour (`MinHook` + TinyCC)                         |                                **2.09 ms** (base 2.29 ms, **~0 ns/call**) |
| Native C detour compile + install                                 |                                              **8.5 + 73.5 ms** (15 calls) |

> Measured in a QEMU/KVM Windows 10 VM; bare-metal Windows x64 numbers are typically lower still.

---

## Building From Source

```bash
bun install
bun run deps
bun run build
bun run typecheck
bun run compile    # Produces native Bun 1.5.0 AOT executable
```

---

## Disclaimer

See [DISCLAIMER.md](DISCLAIMER.md) for responsible-use guidance. Use Exoproc only on software and environments you own or are authorized to inspect.

## License

[MIT](LICENSE) © Serkan
