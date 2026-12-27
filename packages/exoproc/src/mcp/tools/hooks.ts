import { MinHook, type MinHookInstance } from 'bun-minhook';
import {
  AccessorLockedError,
  asDetourHookManager,
  asInterceptHookManager,
  type DetourInterceptHook,
} from 'exoproc-accessors';
import type * as Native from 'bun-winapi';
import {
  createCFunction,
  getActiveContext,
  normalizeType,
  resolveScope,
  runWithAccessor,
  type CTypeOrString,
  type HostAccessor,
  type IMemoryAccessor,
} from 'bun-xffi';
import { resolveWin32Abi } from 'win32-abi';
import { onSessionClose, resolveAccessor } from './session.js';
import { resolveTargetAddress } from './nthread.js';

export type HookEngine = 'minhook';
export type HookMode = 'native' | 'intercept' | 'trace';

/** Re-exported from `win32-abi` for backwards convenience. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`Timed out after ${ms}ms`));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        reject(err);
      },
    );
  });
}

export function resolveAbiSignature(targetSpec: string) {
  const abi = resolveWin32Abi(targetSpec);
  if (!abi) return undefined;
  return {
    dll: abi.dll,
    name: abi.name,
    args: [...abi.args] as CTypeOrString[],
    returns: abi.returns as CTypeOrString,
  };
}

interface ActiveNativeHookRecord {
  hook: Native.DetourHook;
  pid: number;
  engine: HookEngine;
  targetSpec: string;
  address: string;
  detour: string;
  trampoline: string;
  originalBytes: string;
}

export interface HookEventRecord {
  hookId: number;
  target: string;
  tid: number;
  args: string[];
  result?: string;
  error?: string;
  ts: number;
  durationMs: number;
}

interface ActiveJsHookRecord {
  hook: DetourInterceptHook<MinHookInstance>;
  pid: number;
  engine: HookEngine;
  hookId: number;
  targetSpec: string;
  address: string;
  trampoline: string;
  args: string[];
  returns: string;
  mode: 'intercept' | 'trace';
  handler?: (ctx: {
    args: bigint[];
    tid: number;
    hookId: number;
    memory: unknown;
    callOriginal: (...args: (number | bigint)[]) => Promise<bigint>;
  }) => Promise<unknown>;
  hitCount: number;
  maxEvents: number;
  events: HookEventRecord[];
}

interface InterceptRuntime {
  engine: HookEngine;
  manager: Native.InterceptHookManager<any, any>;
  servePromise: Promise<void>;
  hooksById: Map<number, ActiveJsHookRecord>;
}

const activeNativeManagers = new Map<
  string,
  Native.HookManager<Native.DetourHook>
>();
const activeNativeHooks = new Map<string, ActiveNativeHookRecord>();
const activeInterceptRuntimes = new Map<string, InterceptRuntime>();
const activeJsHooks = new Map<string, ActiveJsHookRecord>();

function runtimeKey(pid: number, engine: HookEngine): string {
  return `${pid}:${engine}`;
}

function createDetourEngine(engine: HookEngine, pid: number): MinHook {
  switch (engine) {
    case 'minhook':
      return new MinHook(pid);
    default:
      throw new Error(`Unsupported hook engine: ${String(engine)}`);
  }
}

function getNativeManager(
  pid: number,
  engine: HookEngine,
): Native.HookManager<Native.DetourHook> {
  const key = runtimeKey(pid, engine);
  let manager = activeNativeManagers.get(key);
  if (!manager) {
    manager = asDetourHookManager(createDetourEngine(engine, pid));
    activeNativeManagers.set(key, manager);
  }
  return manager;
}

function getOrCreateInterceptRuntime(
  pid: number,
  engine: HookEngine,
): InterceptRuntime {
  const key = runtimeKey(pid, engine);
  let rt = activeInterceptRuntimes.get(key);
  if (rt) return rt;

  const manager = asInterceptHookManager(createDetourEngine(engine, pid));
  const hooksById = new Map<number, ActiveJsHookRecord>();

  const servePromise = manager
    .serve(async (hit) => {
      const record = hooksById.get(hit.hook.hookId);
      if (!record) {
        await manager.resume(hit, 0n);
        return;
      }

      const start = performance.now();
      const args = await manager.getOriginalArgs(hit);
      let origCalled = false;
      const callOriginal = async (...callArgs: unknown[]) => {
        origCalled = true;
        const flat =
          callArgs.length === 1 && Array.isArray(callArgs[0])
            ? (callArgs[0] as (number | bigint)[])
            : (callArgs as (number | bigint)[]);
        return await manager.callOriginal(
          hit,
          ...(flat.length > 0 ? flat : args),
        );
      };

      const event: HookEventRecord = {
        hookId: record.hookId,
        target: record.targetSpec,
        tid: hit.threadId,
        args: args.map((v) => `0x${v.toString(16)}`),
        ts: Date.now(),
        durationMs: 0,
      };
      record.hitCount++;
      // Record immediately so in-flight or interrupted hits stay visible in hook_events.
      record.events.push(event);
      if (record.events.length > record.maxEvents) {
        record.events.splice(0, record.events.length - record.maxEvents);
      }

      let retVal = 0n;
      try {
        if (record.handler) {
          const out = await record.handler({
            args,
            tid: hit.threadId,
            hookId: record.hookId,
            memory: hit.memory,
            callOriginal,
          });
          if (out === undefined && !origCalled) {
            retVal = await callOriginal(...args);
          } else if (typeof out === 'bigint') {
            retVal = BigInt.asUintN(64, out);
          } else if (typeof out === 'number') {
            retVal = BigInt.asUintN(64, BigInt(Math.trunc(out)));
          } else if (typeof out === 'boolean') {
            retVal = out ? 1n : 0n;
          }
        } else {
          retVal = await callOriginal(...args);
        }
        event.result = `0x${retVal.toString(16)}`;
      } catch (err: unknown) {
        event.error = err instanceof Error ? err.message : String(err);
        if (!origCalled) {
          try {
            retVal = await callOriginal(...args);
          } catch {
            // fall through with 0n
          }
        }
      } finally {
        event.durationMs = Number((performance.now() - start).toFixed(3));
        await withTimeout(manager.resume(hit, retVal), 2000).catch(() => {});
      }
    })
    .catch(() => {
      // expected when manager.close() terminates the serve loop
    });

  rt = { engine, manager, servePromise, hooksById };
  activeInterceptRuntimes.set(key, rt);
  return rt;
}

const HOOK_PROXY_METHODS = new Set([
  'read',
  'readSync',
  'write',
  'writeSync',
  'alloc',
  'allocSync',
  'allocNear',
  'allocNearSync',
  'free',
  'freeSync',
  'protect',
  'protectSync',
  'query',
  'querySync',
  'scan',
  'scanSync',
  'call',
  'callSync',
  'machineCode',
  'machineCodeSync',
]);

function createActiveHookAccessorProxy(pid: number): IMemoryAccessor {
  const resolveActive = (): IMemoryAccessor => {
    const acc = getActiveContext()?.accessor;
    if (!acc) {
      throw new AccessorLockedError(
        `no active hook callback context for PID ${pid}`,
      );
    }
    return acc;
  };
  return new Proxy({} as IMemoryAccessor, {
    get(_target, prop) {
      if (prop === 'processId') return pid;
      // Only expose real accessor methods so `resolveScope()` probes (e.g.
      // `getJavaSync`, `isLocal`, `then`) never trigger a locked-context error.
      if (typeof prop !== 'string' || !HOOK_PROXY_METHODS.has(prop)) {
        return undefined;
      }
      return (...callArgs: unknown[]) => {
        const acc = resolveActive() as unknown as Record<string, unknown>;
        const fn = acc[prop];
        if (typeof fn !== 'function') {
          throw new Error(`Active hook accessor has no method "${prop}"`);
        }
        return (fn as (...a: unknown[]) => unknown).apply(acc, callArgs);
      };
    },
  });
}

function makeRemoteFunctionStub(addr: bigint, label: string) {
  return createCFunction(
    addr,
    ['ptr', []],
    () => {
      throw new Error(
        `Remote hook function ${label} must not be called locally`,
      );
    },
    label,
  );
}

/**
 * Cleanly disables, destroys, and removes all active native and JS intercept
 * hooks for `pid`. Automatically registered with `closeAccessor`.
 */
export async function cleanupHooksForPid(
  pid: number,
  mem?: HostAccessor,
): Promise<void> {
  for (const [key, rt] of Array.from(activeInterceptRuntimes.entries())) {
    if (!key.startsWith(`${pid}:`)) continue;
    activeInterceptRuntimes.delete(key);
    try {
      const closable = rt.manager as { close?: () => Promise<void> };
      if (typeof closable.close === 'function') {
        await withTimeout(closable.close(), 3000);
      } else {
        await withTimeout(rt.manager.destroyAll(), 3000);
      }
      await withTimeout(rt.servePromise, 1000);
    } catch {
      // target thread may be stuck or already exited
    }
  }
  for (const [key, rec] of Array.from(activeJsHooks.entries())) {
    if (rec.pid === pid) activeJsHooks.delete(key);
  }

  for (const [key, record] of Array.from(activeNativeHooks.entries())) {
    if (record.pid !== pid) continue;
    activeNativeHooks.delete(key);
    const manager = activeNativeManagers.get(runtimeKey(pid, record.engine));
    try {
      if (manager && mem) {
        await withTimeout(manager.disable(mem, record.hook), 2000);
        await withTimeout(manager.destroy(mem, record.hook), 2000);
      } else {
        await withTimeout(record.hook.destroy(), 2000);
      }
    } catch {
      // target thread may be stuck or already exited
    }
  }
  for (const key of Array.from(activeNativeManagers.keys())) {
    if (key.startsWith(`${pid}:`)) activeNativeManagers.delete(key);
  }
}

onSessionClose(async (pid, accessor) => {
  await cleanupHooksForPid(pid, accessor);
});

export function listHooks(): {
  hooks: {
    pid: number;
    kind: HookMode;
    engine: HookEngine;
    hookId?: number;
    target: string;
    address: string;
    trampoline: string;
    detour?: string;
    args?: string[];
    returns?: string;
    hitCount?: number;
  }[];
} {
  const hooks = [
    ...Array.from(activeNativeHooks.values()).map((h) => ({
      pid: h.pid,
      kind: 'native' as const,
      engine: h.engine,
      target: h.targetSpec,
      address: h.address,
      trampoline: h.trampoline,
      detour: h.detour,
    })),
    ...Array.from(activeJsHooks.values()).map((h) => ({
      pid: h.pid,
      kind: h.mode,
      engine: h.engine,
      hookId: h.hookId,
      target: h.targetSpec,
      address: h.address,
      trampoline: h.trampoline,
      args: h.args,
      returns: h.returns,
      hitCount: h.hitCount,
    })),
  ];
  return { hooks };
}

const AsyncFunction = Object.getPrototypeOf(async function () {})
  .constructor as new (
  ...args: string[]
) => (...values: unknown[]) => Promise<unknown>;

/**
 * Returns `true` when `handler` clearly identifies a native detour target
 * (hex/decimal address, `"module!Export"`, or an exact `win32-abi` symbol)
 * rather than a JavaScript callback body.
 */
export function isNativeDetourSpec(handler: string): boolean {
  const s = handler.trim();
  if (!s) return false;
  if (/^-?0x[0-9a-fA-F]+$/.test(s) || /^\d+$/.test(s)) return true;
  if (/^[a-zA-Z0-9_.-]+![a-zA-Z_][a-zA-Z0-9_]*$/.test(s)) return true;
  if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(s) && resolveWin32Abi(s) !== undefined) {
    return true;
  }
  return false;
}

export interface InstallHookOptions {
  session?: string | number;
  targetAddress: string | number | bigint;
  /**
   * Optional detour:
   * - hex address, `"module!Export"`, or bare Win32 symbol -> `native` detour
   * - JS async function body -> live `intercept` hook over NamedPipe
   * - omitted -> passive `trace` hook (logs hits & calls original)
   */
  handler?: string;
  /** Optional explicit override (`'minhook'`, default `'minhook'`). */
  engine?: HookEngine;
  /** Optional explicit argument C types (auto-inferred from `win32-abi` when omitted). */
  args?: string[];
  /** Optional explicit return C type (auto-inferred from `win32-abi` when omitted). */
  returns?: string;
  /** Ring buffer size for `intercept`/`trace` modes (default 200). */
  maxEvents?: number;
}

/**
 * Unified hook installer:
 * - `handler` is an address/symbol -> direct native detour (`5-byte JMP` + trampoline)
 * - `handler` is JS code -> live JS callback over shared NamedPipe (`bun-thunks`)
 * - `handler` omitted -> passive JS `trace` mode (logs hits & calls original)
 */
export async function installHook(options: InstallHookOptions): Promise<{
  success: boolean;
  kind: HookMode;
  engine: HookEngine;
  pid: number;
  target: string;
  address: string;
  trampoline: string;
  detour?: string;
  hookId?: number;
  args?: string[];
  returns?: string;
  signatureSource?: 'win32-abi' | 'explicit';
  resolvedDll?: string;
}> {
  const engine: HookEngine = options.engine ?? 'minhook';
  const targetSpec = String(options.targetAddress).trim();
  const target = resolveTargetAddress({ address: targetSpec });
  const mem = await resolveAccessor(options.session);
  const pid = mem.processId;
  const key = `${pid}:0x${target.toString(16)}`;

  if (activeNativeHooks.has(key) || activeJsHooks.has(key)) {
    throw new Error(
      `A hook is already installed at 0x${target.toString(16)} in PID ${pid}`,
    );
  }

  const rawHandler = options.handler?.trim();

  // Native detour mode (auto-detected from address / symbol in `handler`)
  if (rawHandler && isNativeDetourSpec(rawHandler)) {
    const detour = resolveTargetAddress({ address: rawHandler });
    const manager = getNativeManager(pid, engine);
    const targetFn = makeRemoteFunctionStub(
      target,
      `target_0x${target.toString(16)}`,
    );
    const detourFn = makeRemoteFunctionStub(
      detour,
      `detour_0x${detour.toString(16)}`,
    );

    const hook = await manager.create(mem, targetFn);
    await hook.enable(detourFn);

    const address = `0x${target.toString(16)}`;
    const detourHex = `0x${detour.toString(16)}`;
    const trampPtr = (hook as Partial<MinHookInstance>).trampoline;
    const trampoline = trampPtr ? `0x${trampPtr.address.toString(16)}` : '0x0';
    const origBytes = (hook as Partial<MinHookInstance>).originalBytes;
    activeNativeHooks.set(key, {
      hook,
      pid,
      engine,
      targetSpec,
      address,
      detour: detourHex,
      trampoline,
      originalBytes: origBytes ? origBytes.toString('hex') : '',
    });

    return {
      success: true,
      kind: 'native',
      engine,
      pid,
      target: targetSpec,
      address,
      detour: detourHex,
      trampoline,
    };
  }

  // JS intercept / trace mode
  const abiSig = resolveAbiSignature(targetSpec);
  const resolvedArgs: CTypeOrString[] | undefined = options.args
    ? options.args.map((t) => normalizeType(t as CTypeOrString))
    : abiSig?.args;
  const resolvedReturns: CTypeOrString = options.returns
    ? normalizeType(options.returns as CTypeOrString)
    : (abiSig?.returns ?? 'ptr');

  if (!resolvedArgs) {
    throw new Error(
      `No win32-abi signature found for "${targetSpec}". Pass explicit "args" (and optional "returns").`,
    );
  }

  const rt = getOrCreateInterceptRuntime(pid, engine);

  let handlerFn: ActiveJsHookRecord['handler'] | undefined;
  if (rawHandler) {
    const state: Record<string, unknown> = {};
    const scope = resolveScope(createActiveHookAccessorProxy(pid), {
      globals: { state },
    });
    const reserved = new Set([
      'args',
      'tid',
      'hookId',
      'memory',
      'callOriginal',
      'state',
    ]);
    const scopeNames: string[] = [];
    const scopeValues: unknown[] = [];
    for (const [k, v] of Object.entries(scope)) {
      if (reserved.has(k)) continue;
      scopeNames.push(k);
      scopeValues.push(v);
    }
    const compiled = new AsyncFunction(
      'args',
      'tid',
      'hookId',
      'memory',
      'callOriginal',
      'state',
      ...scopeNames,
      rawHandler,
    );
    handlerFn = async (ctx) =>
      await runWithAccessor(
        ctx.memory as HostAccessor,
        () =>
          compiled(
            ctx.args,
            ctx.tid,
            ctx.hookId,
            ctx.memory,
            ctx.callOriginal,
            state,
            ...scopeValues,
          ),
        { sync: false },
      );
  }
  const targetFn = createCFunction(
    target,
    [resolvedReturns, resolvedArgs],
    () => {
      throw new Error(`Remote hook target ${targetSpec} must not run locally`);
    },
    targetSpec,
  );

  const hook = await rt.manager.create(mem, targetFn);
  const record: ActiveJsHookRecord = {
    hook,
    pid,
    engine,
    hookId: hook.hookId,
    targetSpec,
    address: `0x${target.toString(16)}`,
    trampoline: `0x${hook.inner.trampoline.address.toString(16)}`,
    args: resolvedArgs.map(String),
    returns: String(resolvedReturns),
    mode: handlerFn ? 'intercept' : 'trace',
    handler: handlerFn,
    hitCount: 0,
    maxEvents: Math.max(1, options.maxEvents ?? 200),
    events: [],
  };

  rt.hooksById.set(hook.hookId, record);
  activeJsHooks.set(key, record);
  try {
    await hook.enable();
  } catch (err) {
    rt.hooksById.delete(hook.hookId);
    activeJsHooks.delete(key);
    await rt.manager.destroy(mem, hook).catch(() => {});
    throw err;
  }

  return {
    success: true,
    kind: record.mode,
    engine,
    pid,
    hookId: record.hookId,
    target: record.targetSpec,
    address: record.address,
    trampoline: record.trampoline,
    args: record.args,
    returns: record.returns,
    signatureSource: options.args ? 'explicit' : 'win32-abi',
    ...(abiSig ? { resolvedDll: abiSig.dll } : {}),
  };
}

export function getHookEvents(options: {
  targetAddress?: string | number | bigint;
  hookId?: number;
  limit?: number;
  clear?: boolean;
}): {
  count: number;
  events: HookEventRecord[];
} {
  let targetHex: string | undefined;
  if (options.targetAddress !== undefined) {
    const addr = resolveTargetAddress({ address: options.targetAddress });
    targetHex = `0x${addr.toString(16)}`;
  }

  const matched: HookEventRecord[] = [];
  for (const record of activeJsHooks.values()) {
    if (options.hookId !== undefined && record.hookId !== options.hookId) {
      continue;
    }
    if (targetHex !== undefined && record.address !== targetHex) {
      continue;
    }
    matched.push(...record.events);
    if (options.clear) {
      record.events.length = 0;
    }
  }

  matched.sort((a, b) => a.ts - b.ts);
  const limit = Math.max(1, options.limit ?? 50);
  const events = matched.slice(-limit);
  return { count: events.length, events };
}

export async function removeHook(options: {
  session?: string | number;
  targetAddress: string | number | bigint;
}): Promise<{ success: boolean; kind: HookMode; pid: number; target: string }> {
  const target = resolveTargetAddress({ address: options.targetAddress });
  const mem = await resolveAccessor(options.session);
  const pid = mem.processId;
  const key = `${pid}:0x${target.toString(16)}`;

  const jsRecord = activeJsHooks.get(key);
  if (jsRecord) {
    const rt = activeInterceptRuntimes.get(runtimeKey(pid, jsRecord.engine));
    if (rt) {
      await rt.manager.destroy(mem, jsRecord.hook);
      rt.hooksById.delete(jsRecord.hookId);
    }
    activeJsHooks.delete(key);
    return {
      success: true,
      kind: jsRecord.mode,
      pid,
      target: jsRecord.address,
    };
  }

  const record = activeNativeHooks.get(key);
  if (!record) {
    throw new Error(
      `No active hook found at 0x${target.toString(16)} in PID ${pid}`,
    );
  }

  const manager = getNativeManager(pid, record.engine);
  await manager.disable(mem, record.hook);
  await manager.destroy(mem, record.hook);
  activeNativeHooks.delete(key);

  return {
    success: true,
    kind: 'native',
    pid,
    target: record.address,
  };
}
