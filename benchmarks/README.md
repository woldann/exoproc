# Exoproc Benchmarks

Reproducible benchmarks measuring latency, target/host RAM deltas (`Process.getMemoryInfo()`), injected DLL count, `ThunkRegistry` bytes, and `DebugMemoryAccessor` operation counts.

## Run

```bash
bun run build
bun run bench
```

## What `bench-exoproc.ts` measures

- Cold attach (`createAccessor` / `IndirectNThreadHostAccessor`)
- Raw `read` / `write` median latency (8 B, 64 B, 4 KB)
- Remote call throughput (100× `GetCurrentProcessId`): `CreateRemoteThread` vs `NThread` vs `PipeCallLoopAccessor`
- Native C detour overhead (100,000× `add(i, 7)` via `MinHook` + TinyCC, zero IPC)
- JS hook over shared NamedPipe (`exoproc-hooks` `DetourInterceptManager`) — verified return value + median callback latency
- Target & host RAM delta (`WorkingSetSize`, `PrivateUsage`) and loaded DLL count (`ToolhelpSnapshot`)
- Exact `DebugMemoryAccessor` operation counts per phase (`read`, `write`, `alloc`, `free`, `query`, `protect`, `call`)

> Run on native Windows x64 for publishable numbers.
