# Exoproc Benchmarks

Reproducible benchmarks measuring latency (`p50`/`p95`), target/host RAM deltas (`Process.getMemoryInfo()` / `/proc/<pid>/status`), loaded module count, `ThunkRegistry` bytes, and `DebugMemoryAccessor` operation counts.

## Run Exoproc Benchmark

```bash
bun run build
bun run bench
```

## Run Frida Benchmark (optional)

```bash
python3 -m venv /tmp/frida-venv
/tmp/frida-venv/bin/pip install frida frida-tools
/tmp/frida-venv/bin/python benchmarks/bench-frida.py
```

## Notes

- For publishable numbers, run both on native Windows x64 rather than comparing Linux native Frida against Wine.
- Exoproc injects **zero DLLs** and **no JS runtime** into the target process; native C detours run in-process (zero IPC), while `jshook` runs out-of-process over a shared NamedPipe.
- Frida injects `frida-agent` (QuickJS/V8) into the target process, so in-process JS hook throughput is fast while target RAM delta and mapped agent footprint are larger.
