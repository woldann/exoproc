import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getGlobalPluginsDir, getProjectPluginsDir } from './config.js';
import type {
  ExoprocPlugin,
  ExoprocPluginEntry,
  PluginPackageManifest,
} from './types.js';

function isExoprocPlugin(value: unknown): value is ExoprocPlugin {
  if (!value || typeof value !== 'object') return false;
  const v = value as Partial<ExoprocPlugin>;
  return (
    typeof v.name === 'string' &&
    v.name.length > 0 &&
    typeof v.version === 'string'
  );
}

function isLocalSource(source: string): boolean {
  return (
    isAbsolute(source) ||
    source.startsWith('./') ||
    source.startsWith('../') ||
    source.startsWith('file://')
  );
}

/**
 * Extracts the bare npm package name from a specifier that may include a
 * version tag or subpath (e.g. `@scope/pkg@1.2.3` -> `@scope/pkg`,
 * `exoproc-plugin-java@latest` -> `exoproc-plugin-java`).
 */
export function extractPackageName(spec: string): string {
  const trimmed = spec.trim();
  if (trimmed.startsWith('@')) {
    const slash = trimmed.indexOf('/');
    if (slash === -1) return trimmed;
    const atAfterSlash = trimmed.indexOf('@', slash + 1);
    const base = atAfterSlash >= 0 ? trimmed.slice(0, atAfterSlash) : trimmed;
    const secondSlash = base.indexOf('/', slash + 1);
    return secondSlash >= 0 ? base.slice(0, secondSlash) : base;
  }
  const at = trimmed.indexOf('@');
  const base = at >= 0 ? trimmed.slice(0, at) : trimmed;
  const slash = base.indexOf('/');
  return slash >= 0 ? base.slice(0, slash) : base;
}

export function resolvePackageEntryUrl(pkgRoot: string): string | null {
  const pkgJsonPath = join(pkgRoot, 'package.json');
  if (!existsSync(pkgJsonPath)) return null;
  try {
    const pkg = JSON.parse(
      readFileSync(pkgJsonPath, 'utf8'),
    ) as PluginPackageManifest;
    const expDot = pkg.exports?.['.'];
    let entry: string | undefined;
    if (typeof expDot === 'string') {
      entry = expDot;
    } else if (expDot && typeof expDot === 'object') {
      const rec = expDot as Record<string, unknown>;
      if (typeof rec.import === 'string') {
        entry = rec.import;
      } else if (
        rec.import &&
        typeof rec.import === 'object' &&
        typeof (rec.import as { default?: unknown }).default === 'string'
      ) {
        entry = (rec.import as { default: string }).default;
      } else if (typeof rec.default === 'string') {
        entry = rec.default;
      }
    }
    entry ??= pkg.main;
    if (entry) {
      return pathToFileURL(join(pkgRoot, entry)).href;
    }
  } catch {}
  return null;
}

export interface LoadPluginOptions {
  /** Override managed plugin store directories to search for bare packages. */
  searchDirs?: string[];
  /** Explicit directory where a git/extracted plugin lives on disk. */
  installDir?: string;
  cwd?: string;
}

function getDefaultSearchDirs(cwd?: string): string[] {
  const projectDir = getProjectPluginsDir(cwd);
  const globalDir = getGlobalPluginsDir();
  return projectDir === globalDir ? [globalDir] : [projectDir, globalDir];
}

export function resolvePluginPackageDir(
  source: string,
  options: LoadPluginOptions = {},
): string | null {
  if (options.installDir && existsSync(options.installDir)) {
    return options.installDir;
  }
  if (isLocalSource(source)) {
    return source.startsWith('file://') ? null : source;
  }
  const pkgName = extractPackageName(source);
  const searchDirs = options.searchDirs ?? getDefaultSearchDirs(options.cwd);
  for (const dir of searchDirs) {
    const candidate = join(dir, 'node_modules', pkgName);
    if (existsSync(join(candidate, 'package.json'))) {
      return candidate;
    }
  }
  return null;
}

function resolveImportTarget(
  source: string,
  options: LoadPluginOptions = {},
): string {
  if (options.installDir && existsSync(options.installDir)) {
    return (
      resolvePackageEntryUrl(options.installDir) ??
      pathToFileURL(options.installDir).href
    );
  }
  if (isLocalSource(source)) {
    if (source.startsWith('file://')) return source;
    return resolvePackageEntryUrl(source) ?? pathToFileURL(source).href;
  }

  const pkgName = extractPackageName(source);
  const searchDirs = options.searchDirs ?? getDefaultSearchDirs(options.cwd);
  for (const dir of searchDirs) {
    const candidate = join(dir, 'node_modules', pkgName);
    if (existsSync(join(candidate, 'package.json'))) {
      const entryUrl = resolvePackageEntryUrl(candidate);
      if (entryUrl) return entryUrl;
    }
    const pkgJson = join(dir, 'package.json');
    if (existsSync(pkgJson)) {
      try {
        const req = createRequire(pkgJson);
        const resolved = req.resolve(pkgName);
        return pathToFileURL(resolved).href;
      } catch {}
    }
  }

  return source;
}

/**
 * Dynamically imports an `ExoprocPlugin` from a package specifier, managed
 * plugin store, or local path. Supports `export default plugin`,
 * `export const plugin = ...`, or factory functions (`export default () => plugin`).
 */
export async function loadPluginFromSource(
  source: string,
  options: LoadPluginOptions = {},
): Promise<ExoprocPlugin> {
  const target = resolveImportTarget(source, options);
  const mod = (await import(target)) as Record<string, unknown>;
  let candidate: unknown = mod.default ?? mod.plugin ?? mod.exoprocPlugin;
  if (typeof candidate === 'function') {
    candidate = await (candidate as () => unknown)();
  }
  if (!isExoprocPlugin(candidate)) {
    throw new Error(
      `Module "${source}" does not export a valid ExoprocPlugin (expected { name, version }).`,
    );
  }
  return candidate;
}

export async function loadConfiguredPlugins(
  entries: ExoprocPluginEntry[],
  options: Omit<LoadPluginOptions, 'installDir'> = {},
): Promise<{
  plugins: ExoprocPlugin[];
  disabledNames: Set<string>;
  sources: Map<string, string>;
}> {
  const plugins: ExoprocPlugin[] = [];
  const disabledNames = new Set<string>();
  const sources = new Map<string, string>();

  for (const entry of entries) {
    if (!entry.enabled) {
      disabledNames.add(entry.name);
      continue;
    }
    const plugin = await loadPluginFromSource(entry.source, {
      ...options,
      ...(entry.installDir ? { installDir: entry.installDir } : {}),
    });
    plugins.push(plugin);
    sources.set(plugin.name, entry.source);
  }

  return { plugins, disabledNames, sources };
}
