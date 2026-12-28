import { AsyncLocalStorage } from 'node:async_hooks';
import type { IMemoryAccessor } from './iaccessor.js';
import type { IStructArena } from './struct/arena.js';
import type { RunnerScope, RunOnOptions } from './win/symbols.js';

type ScopeFactory = (
  accessor: IMemoryAccessor,
  options?: RunOnOptions,
) => RunnerScope;

let scopeFactory: ScopeFactory | null = null;

export function registerScopeFactory(factory: ScopeFactory): void {
  scopeFactory = factory;
}

export function resolveScope(
  accessor: IMemoryAccessor,
  options?: RunOnOptions,
): RunnerScope {
  if (!scopeFactory) {
    throw new Error(
      'Scope factory not registered. Ensure win/symbols.js is loaded.',
    );
  }
  return scopeFactory(accessor, options);
}

export interface AccessorContext {
  readonly accessor: IMemoryAccessor;
  readonly arena?: IStructArena;
  readonly inCall?: boolean;
  readonly preferUnicode?: boolean;
}

let accessorStorage: AsyncLocalStorage<AccessorContext> | undefined;

function getStorage(): AsyncLocalStorage<AccessorContext> {
  if (!accessorStorage) {
    accessorStorage = new AsyncLocalStorage<AccessorContext>();
  }
  return accessorStorage;
}

/**
 * Returns the currently active accessor for the ambient execution context,
 * or `undefined` if no ambient accessor scope is active.
 */
export function getActiveAccessor(): IMemoryAccessor | undefined {
  return accessorStorage?.getStore()?.accessor;
}

/**
 * Returns the active AccessorContext if one is currently bound.
 */
export function getActiveContext(): AccessorContext | undefined {
  return accessorStorage?.getStore();
}

/**
 * Returns the active {@link IStructArena} bound by the current `run()` / `execute()`
 * scope (e.g. `NShmArena` when `sharedMemory: true`), or `undefined` if none is bound.
 */
export function getActiveArena(): IStructArena | undefined {
  return (
    accessorStorage?.getStore()?.arena ??
    getActiveAccessor()?.getStructArena?.()
  );
}

/**
 * Runs an asynchronous callback or code snippet within the ambient context of the specified accessor.
 * Any Win32 CFunction invoked inside this scope without an explicit leading accessor
 * will automatically route its execution through `accessor.call(...)`.
 *
 * Scope variables and Win32 functions (e.g. `GetModuleHandle`, `MessageBox`, `VirtualAlloc`)
 * are passed as parameters into the callback, with dual A/W functions resolving to Unicode
 * (e.g. `MessageBox` -> `MessageBoxW`) by default.
 */
export async function runOn<T>(
  accessor: IMemoryAccessor,
  fn: ((scope: RunnerScope) => Promise<T> | T) | string,
  options: RunOnOptions = {},
): Promise<T> {
  if (typeof fn === 'string') {
    return execute(accessor, fn, options);
  }

  const preferUnicode = options.preferUnicode ?? options.unicode ?? true;
  const arena = await accessor.ensureStructArena?.();
  const ctx: AccessorContext = {
    accessor,
    arena,
    inCall: false,
    preferUnicode,
  };
  const scope = resolveScope(accessor, options);

  if (options.timeoutMs && options.timeoutMs > 0) {
    const taskPromise = getStorage().run(ctx, async () => fn(scope));
    // Prevent an unhandledRejection crash if the task settles/fails after timeout wins.
    taskPromise.catch(() => {});
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(new Error(`Execution timed out after ${options.timeoutMs}ms`)),
        options.timeoutMs,
      );
    });
    try {
      return await Promise.race([taskPromise, timeoutPromise]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return await getStorage().run(ctx, async () => {
    return await fn(scope);
  });
}

/**
 * Executes a code snippet or function within the ambient accessor context.
 * All Win32 API functions, libraries, memory, accessor references, and optional
 * print helpers are directly in scope as bare local variables.
 */
export async function execute<T = unknown>(
  accessor: IMemoryAccessor,
  codeOrFn: string | ((scope: RunnerScope) => Promise<T> | T),
  options: RunOnOptions = {},
): Promise<T> {
  if (typeof codeOrFn === 'function') {
    return runOn(accessor, codeOrFn, options);
  }

  const scope = resolveScope(accessor, options);
  let cleanCode = codeOrFn;
  const rawTrimmed = codeOrFn.trim();

  // Auto-return final expression if eligible (Nashorn / REPL style)
  const lines = rawTrimmed.split('\n');
  let lastIdx = lines.length - 1;
  while (lastIdx >= 0) {
    const line = lines[lastIdx];
    if (line !== undefined && line.trim() === '') {
      lastIdx--;
    } else {
      break;
    }
  }
  const lastLine = lines[lastIdx]?.trim();
  if (lastIdx >= 0 && lastLine !== undefined) {
    const isEligible =
      !lastLine.startsWith('return ') &&
      !lastLine.startsWith('const ') &&
      !lastLine.startsWith('let ') &&
      !lastLine.startsWith('var ') &&
      !lastLine.startsWith('//') &&
      !lastLine.startsWith('/*') &&
      !lastLine.startsWith('import ') &&
      !lastLine.startsWith('export ') &&
      !lastLine.endsWith(';') &&
      !lastLine.endsWith('}');
    if (isEligible) {
      lines[lastIdx] = `return (${lastLine});`;
      cleanCode = lines.join('\n');
    }
  }

  // Transparently transpile TypeScript to JavaScript via Bun if available
  if (typeof Bun !== 'undefined' && (Bun as any).Transpiler) {
    try {
      const transpiler = new (Bun as any).Transpiler({ loader: 'ts' });
      cleanCode = transpiler.transformSync(cleanCode);
    } catch {
      // Fallback to untranspiled code
    }
  }

  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const argNames = Object.keys(scope);
  const argValues = Object.values(scope);
  const fn = new AsyncFunction(...argNames, cleanCode);

  return runOn(accessor, () => fn(...argValues), options);
}

/**
 * Runs a callback with `accessor` bound as the active async context without
 * rebuilding the full Win32 runner scope (ideal for hot hook callbacks whose
 * scope was compiled once at install time).
 */
export function runWithAccessor<T>(
  accessor: IMemoryAccessor,
  fn: () => Promise<T> | T,
  options: { preferUnicode?: boolean } = {},
): Promise<T> | T {
  const ctx: AccessorContext = {
    accessor,
    inCall: false,
    preferUnicode: options.preferUnicode ?? true,
  };
  return getStorage().run(ctx, fn);
}

/**
 * Executes a function with `inCall: true` flag set in the active context.
 * Used internally by CFunction wrappers to avoid re-entrant loops when an accessor
 * internally invokes helper CFunctions.
 */
export function executeInCall<T>(ctx: AccessorContext, fn: () => T): T {
  const callCtx: AccessorContext = { ...ctx, inCall: true };
  return getStorage().run(callCtx, fn);
}

/**
 * Runs `fn` with `inCall: true` if an ambient accessor context is active,
 * preventing internal helper `CFunction` calls (e.g. `malloc`, `VirtualAlloc`,
 * `VirtualQuery`) from being re-routed through the ambient accessor.
 */
export function runInCall<T>(fn: () => T): T {
  const ctx = getActiveContext();
  if (ctx && !ctx.inCall) {
    return executeInCall(ctx, fn);
  }
  return fn();
}
