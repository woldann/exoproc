#!/usr/bin/env python3
"""Reproducible Frida benchmark matching benchmarks/bench-exoproc.ts metrics."""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

try:
    import frida
except ImportError:
    print(
        "ERROR: frida not installed. Run: python3 -m venv /tmp/frida-venv && /tmp/frida-venv/bin/pip install frida frida-tools",
        file=sys.stderr,
    )
    sys.exit(1)

TARGET_C = r"""
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

__attribute__((noinline))
int32_t bench_add(int32_t a, int32_t b) {
    asm volatile("" ::: "memory");
    return a + b;
}

__attribute__((noinline))
int64_t bench_loop(int32_t n) {
    int64_t acc = 0;
    for (int32_t i = 0; i < n; i++) {
        acc += bench_add(i, 7);
    }
    return acc;
}

int main(void) {
    printf("READY %p %p\n", (void*)bench_add, (void*)bench_loop);
    fflush(stdout);
    for (;;) sleep(1);
    return 0;
}
"""


def read_proc_ram_kb(pid: int) -> dict:
    rss = 0.0
    hwm = 0.0
    try:
        with open(f"/proc/{pid}/status", "r", encoding="utf-8") as f:
            for line in f:
                if line.startswith("VmRSS:"):
                    rss = float(line.split()[1])
                elif line.startswith("VmHWM:"):
                    hwm = float(line.split()[1])
    except OSError:
        pass
    return {"rssKB": rss, "hwmKB": hwm}


def read_proc_maps(pid: int) -> set:
    items = set()
    try:
        with open(f"/proc/{pid}/maps", "r", encoding="utf-8") as f:
            for line in f:
                parts = line.strip().split(None, 5)
                if len(parts) == 6 and (parts[5].startswith("/") or "frida" in parts[5]):
                    items.add(parts[5])
    except OSError:
        pass
    return items


def percentile(values: list[float], p: float) -> float:
    if not values:
        return 0.0
    s = sorted(values)
    idx = min(len(s) - 1, int((p / 100.0) * len(s)))
    return s[idx]


def dist(values: list[float], digits: int = 1) -> dict:
    return {
        "p50": round(percentile(values, 50), digits),
        "p95": round(percentile(values, 95), digits),
    }


def spawn_target(binary: str):
    proc = subprocess.Popen(
        [binary], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True
    )
    line = proc.stdout.readline().strip()
    if not line.startswith("READY "):
        proc.kill()
        raise RuntimeError(f"Target failed to start: {line!r}")
    _, add_addr, loop_addr = line.split()
    return proc, add_addr, loop_addr


def main() -> None:
    cc = shutil.which("cc") or shutil.which("gcc")
    if not cc:
        raise RuntimeError("No C compiler (cc/gcc) found")

    tmpdir = tempfile.mkdtemp(prefix="frida-bench-")
    try:
        src = os.path.join(tmpdir, "target.c")
        exe = os.path.join(tmpdir, "target")
        with open(src, "w", encoding="utf-8") as f:
            f.write(TARGET_C)
        subprocess.check_call([cc, "-O2", "-rdynamic", src, "-o", exe])

        host_pid = os.getpid()

        # 1. Attach latency (3 runs)
        attach_samples = []
        for _ in range(3):
            p, _, _ = spawn_target(exe)
            try:
                t0 = time.perf_counter()
                session = frida.attach(p.pid)
                script = session.create_script("rpc.exports = { ping() { return 1; } };")
                script.load()
                script.exports_sync.ping()
                attach_samples.append((time.perf_counter() - t0) * 1000.0)
                script.unload()
                session.detach()
            finally:
                p.kill()
                p.wait()

        # 2. Full run on one target for RAM, RW, 100k hook, and loaded module delta
        p, add_addr, loop_addr = spawn_target(exe)
        try:
            maps_before = read_proc_maps(p.pid)
            t_ram0 = read_proc_ram_kb(p.pid)
            h_ram0 = read_proc_ram_kb(host_pid)

            session = frida.attach(p.pid)
            js = f"""
            const addPtr = ptr("{add_addr}");
            const loopPtr = ptr("{loop_addr}");
            const loopFn = new NativeFunction(loopPtr, "int64", ["int32"]);
            const addFn = new NativeFunction(addPtr, "int32", ["int32", "int32"]);
            let hookListener = null;

            function median(arr) {{
              arr.sort((a, b) => a - b);
              return arr[Math.floor(arr.length / 2)];
            }}

            rpc.exports = {{
              benchRw(size, iters) {{
                const buf = Memory.alloc(size);
                const data = new Array(size).fill(0x42);
                const readTimes = [];
                const writeTimes = [];
                for (let i = 0; i < iters; i++) {{
                  const tw = Date.now();
                  buf.writeByteArray(data);
                  writeTimes.push((Date.now() - tw) * 1000);
                  const tr = Date.now();
                  buf.readByteArray(size);
                  readTimes.push((Date.now() - tr) * 1000);
                }}
                return {{ sizeBytes: size, readMedianUs: median(readTimes), writeMedianUs: median(writeTimes) }};
              }},
              runLoop(n) {{
                return loopFn(n).toString();
              }},
              installJsHook() {{
                const t0 = Date.now();
                hookListener = Interceptor.attach(addPtr, {{
                  onEnter(args) {{ this.a = args[0].toInt32(); }},
                  onLeave(retval) {{ retval.replace(retval.toInt32() + 1); }}
                }});
                return Date.now() - t0;
              }},
              removeHook() {{
                if (hookListener) {{
                  hookListener.detach();
                  hookListener = null;
                }}
              }},
              callAddHost(a, b) {{
                return addFn(a, b);
              }},
              installEmptyAttach() {{
                hookListener = Interceptor.attach(addPtr, {{}});
              }}
            }};
            """
            script = session.create_script(js)
            script.load()

            t_ram_attach = read_proc_ram_kb(p.pid)
            h_ram_attach = read_proc_ram_kb(host_pid)
            maps_after = read_proc_maps(p.pid)
            added_maps = sorted(maps_after - maps_before)

            # RW timing from host RPC (apples-to-apples cross-process round-trip)
            rw_results = []
            for size in (8, 64, 4096):
                rw_results.append(script.exports_sync.bench_rw(size, 200))

            # 100k in-process calls: baseline vs Interceptor.attach (JS hook!)
            n = 100_000
            t0 = time.perf_counter()
            base_sum = script.exports_sync.run_loop(n)
            base_ms = (time.perf_counter() - t0) * 1000.0

            t_inst = time.perf_counter()
            script.exports_sync.install_js_hook()
            install_ms = (time.perf_counter() - t_inst) * 1000.0

            t_ram_hook = read_proc_ram_kb(p.pid)
            h_ram_hook = read_proc_ram_kb(host_pid)

            t0 = time.perf_counter()
            hook_sum = script.exports_sync.run_loop(n)
            hook_ms = (time.perf_counter() - t0) * 1000.0

            # Single host->target hooked call latency (50 iters)
            call_times = []
            for i in range(50):
                tc = time.perf_counter()
                script.exports_sync.call_add_host(i, 7)
                call_times.append((time.perf_counter() - tc) * 1000.0 * 1000.0)

            script.exports_sync.remove_hook()
            script.unload()
            session.detach()

            result = {
                "tool": f"frida-{frida.__version__}",
                "env": f"{sys.platform}-native",
                "attachMs": dist(attach_samples, 2),
                "rwInProcessNote": "bench_rw ran inside Frida agent JS (zero cross-process IPC); host RPC calls measured below",
                "rw": rw_results,
                "hook100kCalls": {
                    "installMs": round(install_ms, 2),
                    "baselineMs": round(base_ms, 2),
                    "baselineChecksum": base_sum,
                    "jsHookMs": round(hook_ms, 2),
                    "jsHookChecksum": hook_sum,
                    "overheadNsPerCall": round(((hook_ms - base_ms) * 1e6) / n, 2),
                },
                "hostRpcHookedCallUs": dist(call_times, 1),
                "ramBaseline": {
                    "targetRssKB": round(t_ram0["rssKB"], 1),
                    "hostRssKB": round(h_ram0["rssKB"], 1),
                },
                "ramDeltaAfterAttach": {
                    "targetRssDeltaKB": round(t_ram_attach["rssKB"] - t_ram0["rssKB"], 1),
                    "hostRssDeltaKB": round(h_ram_attach["rssKB"] - h_ram0["rssKB"], 1),
                },
                "ramDeltaAfterHook": {
                    "targetRssDeltaKB": round(t_ram_hook["rssKB"] - t_ram_attach["rssKB"], 1),
                    "hostRssDeltaKB": round(h_ram_hook["rssKB"] - h_ram_attach["rssKB"], 1),
                },
                "ramDeltaTotalVsRawTarget": {
                    "targetRssDeltaKB": round(t_ram_hook["rssKB"] - t_ram0["rssKB"], 1),
                    "hostRssDeltaKB": round(h_ram_hook["rssKB"] - h_ram0["rssKB"], 1),
                },
                "extraMappingsCount": len(added_maps),
                "addedFridaMappings": [m for m in added_maps if "frida" in m.lower()][:10],
            }
            print(json.dumps(result, indent=2))
        finally:
            p.kill()
            p.wait()
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)


if __name__ == "__main__":
    main()
