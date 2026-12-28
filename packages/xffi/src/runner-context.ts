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
const AsyncFunction = Object.getPrototypeOf(async function () {})
  .constructor as new (
  ...args: string[]
) => (...values: unknown[]) => Promise<unknown>;
const evalCodeMap = new Map<string, string>();
const evalScopeMap = new Map<string, Record<string, unknown>>();
let evalPluginRegistered = false;
let evalSeq = 0;

function ensureEvalPlugin(): void {
  if (evalPluginRegistered) return;
  evalPluginRegistered = true;
  Bun.plugin({
    name: 'exoproc-eval-modules',
    setup(build) {
      build.onLoad({ filter: /.*/, namespace: 'exoproc-eval' }, (args) => ({
        contents: evalCodeMap.get(args.path) ?? '',
        loader: 'ts',
      }));
      build.onLoad({ filter: /.*/, namespace: 'exoproc-scope' }, (args) => ({
        exports: evalScopeMap.get(args.path) ?? {},
        loader: 'object',
      }));
    },
  });
}

/**
 * Extracts concrete named exports requested from `exoproc:win32` / `exoproc:scope`
 * so Bun's `loader: 'object'` can serve lazy Proxy properties as named ES imports.
 */
function materializeScopeExports(
  code: string,
  scope: RunnerScope,
): Record<string, unknown> {
  const exportsObj: Record<string, unknown> = {
    default: scope,
    ...scope,
  };
  const namedImportRe =
    /import\s+(?:type\s+)?(?:[A-Za-z_$][\w$]*\s*,\s*)?\{([^}]+)\}\s+from\s+["']exoproc:(?:win32|scope)["']/g;
  let match: RegExpExecArray | null;
  while ((match = namedImportRe.exec(code)) !== null) {
    const specifiers = match[1]!.split(',');
    for (const spec of specifiers) {
      const cleaned = spec
        .trim()
        .replace(/^type\s+/, '')
        .split(/\s+as\s+/)[0]
        ?.trim();
      if (cleaned && !(cleaned in exportsObj)) {
        exportsObj[cleaned] = (scope as Record<string, unknown>)[cleaned];
      }
    }
  }
  return exportsObj;
}

/**
 * Splits leading/top-level `import ...` statements from executable body so
 * snippets containing `import` + `return`/`await` run as genuine ES modules.
 */
function splitImportsAndBody(code: string): { imports: string; body: string } {
  const importRe =
    /^[ \t]*import\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["'][^"']+["'];?[ \t]*$/gm;
  const imports: string[] = [];
  const body = code.replace(importRe, (stmt) => {
    imports.push(stmt);
    return '';
  });
  return { imports: imports.join('\n'), body };
}

async function executeAsModule<T>(
  code: string,
  scope: RunnerScope,
  globals?: Record<string, unknown>,
): Promise<T> {
  ensureEvalPlugin();
  const id = String(++evalSeq);
  const rewritten = code.replace(
    /((?:from|import)\s+["'])exoproc:(?:win32|scope)(["'])/g,
    `$1exoproc-scope:${id}$2`,
  );
  const hasExplicitExport = /^[ \t]*export\s+/m.test(rewritten);
  const globalKeys = Object.keys(globals ?? {}).filter((k) =>
    /^[A-Za-z_$][\w$]*$/.test(k),
  );
  const moduleSource = hasExplicitExport
    ? rewritten
    : (() => {
        const { imports, body } = splitImportsAndBody(rewritten);
        const scopeHeader =
          globalKeys.length > 0
            ? `import { default as __exoproc_scope__ } from "exoproc-scope:${id}";\n`
            : '';
        const globalsBinding =
          globalKeys.length > 0
            ? `const { ${globalKeys.join(', ')} } = __exoproc_scope__;\n`
            : '';
        return `${imports}\n${scopeHeader}export default await (async () => {\n${globalsBinding}${body}\n})();`;
      })();

  evalCodeMap.set(id, moduleSource);
  evalScopeMap.set(id, materializeScopeExports(code, scope));
  try {
    const mod = (await import(`exoproc-eval:${id}`)) as { default: T };
    return mod.default;
  } finally {
    evalCodeMap.delete(id);
    evalScopeMap.delete(id);
  }
}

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

export interface CompileScriptOptions extends RunOnOptions {
  /** Extra parameter names injected ahead of scope bindings (e.g. hook hit args). */
  params?: string[];
  /** Auto-return the final expression (REPL style). Defaults to `false`. */
  autoReturn?: boolean;
}

function applyAutoReturn(code: string): string {
  const lines = code.trim().split('\n');
  let lastIdx = lines.length - 1;
  while (lastIdx >= 0 && lines[lastIdx]?.trim() === '') {
    lastIdx--;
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
      return lines.join('\n');
    }
  }
  return code;
}

/**
 * Compiles a JS/TS snippet once with `Bun.Transpiler` and caches per-accessor
 * Win32 scope values in a `WeakMap` so hot callbacks (e.g. JS hooks) avoid
 * recompiling or rebuilding scopes on every hit.
 */
export function compileScript<T = unknown>(
  templateAccessor: IMemoryAccessor,
  code: string,
  options: CompileScriptOptions = {},
): (accessor: IMemoryAccessor, ...paramValues: unknown[]) => Promise<T> {
  const params = options.params ?? [];
  const reserved = new Set(params);
  const templateScope = resolveScope(templateAccessor, options);
  const scopeNames = Object.keys(templateScope).filter((k) => !reserved.has(k));

  const cleanCode = options.autoReturn ? applyAutoReturn(code) : code;
  const wrapped = `async function __exoproc_exec__() {\n${cleanCode}\n}`;
  const transpiled = tsTranspiler.transformSync(wrapped);
  const compiled = new AsyncFunction(
    ...params,
    ...scopeNames,
    `${transpiled}\nreturn __exoproc_exec__();`,
  );

  const perAccessorValues = new WeakMap<object, unknown[]>();
  return (accessor: IMemoryAccessor, ...paramValues: unknown[]) => {
    let scopeValues = perAccessorValues.get(accessor);
    if (!scopeValues) {
      const boundScope =
        accessor === templateAccessor
          ? (templateScope as Record<string, unknown>)
          : (resolveScope(accessor, options) as Record<string, unknown>);
      scopeValues = scopeNames.map((name) => boundScope[name]);
      perAccessorValues.set(accessor, scopeValues);
    }
    return withOptionalTimeout(
      compiled(...paramValues, ...scopeValues) as Promise<T>,
      options.timeoutMs,
    );
  };
}

/**
 * Executes a JavaScript/TypeScript snippet or callback with a full Win32
 * execution scope bound directly to `accessor`.
 *
 * Snippets containing `import` statements execute as real ES modules via
 * `Bun.plugin` with per-call isolated `exoproc:win32` / `exoproc:scope`
 * virtual modules; snippets without imports use the compiled `AsyncFunction` path.
 */
export async function execute<T = unknown>(
  accessor: IMemoryAccessor,
  codeOrFn: string | ((scope: RunnerScope) => Promise<T> | T),
  options: RunOnOptions = {},
): Promise<T> {
  if (typeof codeOrFn === 'function') {
    return runOn(accessor, codeOrFn, options);
  }

  const cleanCode = applyAutoReturn(codeOrFn);
  if (tsTranspiler.scanImports(cleanCode).length > 0) {
    const scope = await createBoundScope(accessor, options);
    return withOptionalTimeout(
      executeAsModule<T>(cleanCode, scope, options.globals),
      options.timeoutMs,
    );
  }

  await accessor.ensureStructArena?.();
  const compiled = compileScript<T>(accessor, cleanCode, options);
  return compiled(accessor);
}
