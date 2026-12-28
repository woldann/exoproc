import type { IMemoryAccessor } from './iaccessor.js';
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

/**
 * Creates a Win32 execution scope explicitly bound to `accessor` (and its
 * `IStructArena`, initialized lazily via `ensureStructArena()`).
 */
export async function createBoundScope(
  accessor: IMemoryAccessor,
  options: RunOnOptions = {},
): Promise<RunnerScope> {
  await accessor.ensureStructArena?.();
  return resolveScope(accessor, options);
}

const tsTranspiler = new Bun.Transpiler({ loader: 'ts' });

async function withOptionalTimeout<T>(
  promise: Promise<T>,
  timeoutMs?: number,
): Promise<T> {
  if (!timeoutMs || timeoutMs <= 0) return promise;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Execution timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Runs a callback or script string with a scope explicitly bound to `accessor`.
 * Zero `AsyncLocalStorage` -- every Win32 symbol, struct class, and memory
 * helper on `scope` routes directly to `accessor`.
 */
export async function runOn<T>(
  accessor: IMemoryAccessor,
  fnOrCode: string | ((scope: RunnerScope) => Promise<T> | T),
  options: RunOnOptions = {},
): Promise<T> {
  if (typeof fnOrCode === 'string') {
    return execute(accessor, fnOrCode, options);
  }
  const scope = await createBoundScope(accessor, options);
  return withOptionalTimeout(
    Promise.resolve().then(() => fnOrCode(scope)),
    options.timeoutMs,
  );
}

/**
 * Executes a JavaScript/TypeScript snippet or callback with a full Win32
 * execution scope bound directly to `accessor`.
 */
export async function execute<T = unknown>(
  accessor: IMemoryAccessor,
  codeOrFn: string | ((scope: RunnerScope) => Promise<T> | T),
  options: RunOnOptions = {},
): Promise<T> {
  if (typeof codeOrFn === 'function') {
    return runOn(accessor, codeOrFn, options);
  }

  const scope = await createBoundScope(accessor, options);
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

  const wrapped = `async function __exoproc_exec__() {\n${cleanCode}\n}`;
  const transpiled = tsTranspiler.transformSync(wrapped);
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const argNames = Object.keys(scope);
  const argValues = Object.values(scope);
  const fn = new AsyncFunction(
    ...argNames,
    `${transpiled}\nreturn __exoproc_exec__();`,
  );

  return withOptionalTimeout(fn(...argValues), options.timeoutMs);
}
