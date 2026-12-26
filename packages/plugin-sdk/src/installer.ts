import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import {
  getGlobalPluginsConfigPath,
  getGlobalPluginsDir,
  getProjectPluginsConfigPath,
  getProjectPluginsDir,
  inferPluginName,
  readPluginsConfig,
  removePluginEntry,
  resolveConfiguredPlugins,
  setPluginEnabled,
  upsertPluginEntry,
} from './config.js';
import { loadPluginFromSource } from './loader.js';
import type {
  ExoprocPlugin,
  ExoprocPluginEntry,
  PluginCatalogEntry,
  PluginInstallSourceKind,
  PluginPackageManifest,
} from './types.js';

/**
 * Default built-in plugin catalog (empty until standalone plugins are published).
 * Users can still pass `--url <marketplace.json>`, a `gh:owner/repo/subdir` spec,
 * an https `.tar.gz` URL, or a local directory path.
 */
export const DEFAULT_PLUGIN_CATALOG: PluginCatalogEntry[] = [];

const URL_PREFIX_RE = /^https?:\/\//i;
const GIT_PREFIX_RE = /^(gh|github|gitlab|bitbucket|sourcehut|git\+):/i;

/**
 * Fetches an optional remote `marketplace.json` / plugin catalog URL and merges
 * it with `DEFAULT_PLUGIN_CATALOG` (remote entries override defaults by `name`).
 */
export async function fetchPluginCatalog(
  catalogUrl?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<PluginCatalogEntry[]> {
  if (!catalogUrl) return [...DEFAULT_PLUGIN_CATALOG];
  const res = await fetchImpl(catalogUrl);
  if (!res.ok) {
    throw new Error(
      `Failed to fetch plugin catalog "${catalogUrl}": HTTP ${res.status} ${res.statusText}`,
    );
  }
  const raw = (await res.json()) as
    PluginCatalogEntry[] | { plugins?: PluginCatalogEntry[] };
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(raw?.plugins)
      ? raw.plugins
      : [];
  const merged = new Map<string, PluginCatalogEntry>();
  for (const c of DEFAULT_PLUGIN_CATALOG) merged.set(c.name, c);
  for (const c of list) {
    if (
      c &&
      typeof c.name === 'string' &&
      c.name.trim() &&
      typeof c.source === 'string' &&
      c.source.trim()
    ) {
      merged.set(c.name.trim(), {
        name: c.name.trim(),
        source: c.source.trim(),
        description: typeof c.description === 'string' ? c.description : '',
        ...(typeof c.sha256 === 'string' ? { sha256: c.sha256 } : {}),
        ...(Array.isArray(c.requires) ? { requires: c.requires } : {}),
      });
    }
  }
  return Array.from(merged.values());
}

export function classifyPluginSource(spec: string): PluginInstallSourceKind {
  const trimmed = spec.trim();
  if (
    isAbsolute(trimmed) ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../') ||
    trimmed.startsWith('file://')
  ) {
    return 'local';
  }
  if (URL_PREFIX_RE.test(trimmed)) {
    return 'tarball';
  }
  if (GIT_PREFIX_RE.test(trimmed)) {
    return 'git';
  }
  throw new Error(
    `Unsupported plugin source "${trimmed}". Use a GitHub spec (\`gh:owner/repo/subdir#ref\`), an https tarball URL, a local directory path, or a catalog alias.`,
  );
}

export function resolveCatalogEntry(
  input: string,
  catalog: PluginCatalogEntry[] = DEFAULT_PLUGIN_CATALOG,
): PluginCatalogEntry | undefined {
  const key = input.trim().toLowerCase();
  return catalog.find(
    (c) => c.name.toLowerCase() === key || c.source.toLowerCase() === key,
  );
}

/**
 * Resolves a short catalog alias (e.g. `my-plugin` or `my-plugin#v0.2.0` ->
 * pinned ref) against the given catalog. Unknown specs are returned unchanged.
 */
export function resolvePluginSpec(
  input: string,
  catalog: PluginCatalogEntry[] = DEFAULT_PLUGIN_CATALOG,
): { spec: string; catalogEntry?: PluginCatalogEntry } {
  const trimmed = input.trim();
  const direct = resolveCatalogEntry(trimmed, catalog);
  if (direct) {
    return { spec: direct.source, catalogEntry: direct };
  }
  const hashIdx = trimmed.indexOf('#');
  if (hashIdx > 0 && !URL_PREFIX_RE.test(trimmed)) {
    const alias = trimmed.slice(0, hashIdx);
    const ref = trimmed.slice(hashIdx);
    const hit = resolveCatalogEntry(alias, catalog);
    if (hit && !URL_PREFIX_RE.test(hit.source)) {
      const base = hit.source.replace(/#.*$/, '');
      return { spec: `${base}${ref}`, catalogEntry: hit };
    }
  }
  return { spec: trimmed };
}

function readManifest(dir: string | null): PluginPackageManifest | null {
  if (!dir) return null;
  const pkgPath = join(dir, 'package.json');
  if (!existsSync(pkgPath)) return null;
  try {
    return JSON.parse(readFileSync(pkgPath, 'utf8')) as PluginPackageManifest;
  } catch {
    return null;
  }
}

function sanitizeDirName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
}

function inferRemoteName(spec: string): string {
  const cleaned = spec
    .replace(/\?.*$/, '')
    .replace(/#.*$/, '')
    .replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  const last = parts.pop() || cleaned;
  if (last === 'plugin' && parts.length > 0) {
    const prev = parts.pop()!;
    if (prev === 'packages' && parts.length > 0) {
      return inferPluginName(parts.pop()!);
    }
    return inferPluginName(prev);
  }
  return inferPluginName(
    last
      .replace(/\.tar\.gz$/i, '')
      .replace(/\.tgz$/i, '')
      .replace(/\.git$/i, ''),
  );
}

function isInsideDir(baseDir: string, targetPath: string): boolean {
  const base = resolve(baseDir);
  const target = resolve(targetPath);
  const sep = base.includes('\\') ? '\\' : '/';
  return target.startsWith(`${base}${sep}`);
}

function resolveGitTarball(spec: string): { url: string; subdir: string } {
  const hashIdx = spec.indexOf('#');
  const rawBase = hashIdx >= 0 ? spec.slice(0, hashIdx) : spec;
  const ref = hashIdx >= 0 ? spec.slice(hashIdx + 1) || 'HEAD' : 'HEAD';
  const match = rawBase.match(/^(gh|github|gitlab|bitbucket):(.+)$/i);
  if (!match) {
    throw new Error(
      `Unsupported git plugin spec "${spec}". Use gh:owner/repo[/subdir][#ref], gitlab:owner/repo, or bitbucket:owner/repo.`,
    );
  }
  const provider = match[1]!.toLowerCase();
  const parts = match[2]!.split('/').filter(Boolean);
  if (parts.length < 2) {
    throw new Error(`Invalid git plugin spec "${spec}": expected owner/repo.`);
  }
  const [owner, repo, ...subParts] = parts;
  const subdir = subParts.join('/');
  const encodedRef = encodeURIComponent(ref);
  if (provider === 'gitlab') {
    return {
      url: `https://gitlab.com/${owner}/${repo}/-/archive/${encodedRef}/${repo}-${encodedRef}.tar.gz`,
      subdir,
    };
  }
  if (provider === 'bitbucket') {
    return {
      url: `https://bitbucket.org/${owner}/${repo}/get/${encodedRef}.tar.gz`,
      subdir,
    };
  }
  return {
    url: `https://codeload.github.com/${owner}/${repo}/tar.gz/${encodedRef}`,
    subdir,
  };
}

async function downloadGitTemplate(
  spec: string,
  opts: { dir: string; force?: boolean },
): Promise<{ dir: string }> {
  const { url, subdir } = resolveGitTarball(spec);
  return downloadAndExtractTarball(url, {
    dir: opts.dir,
    force: opts.force,
    subdir,
  });
}

export async function downloadAndExtractTarball(
  url: string,
  opts: {
    dir: string;
    sha256?: string;
    force?: boolean;
    subdir?: string;
    fetchImpl?: typeof fetch;
  },
): Promise<{ dir: string; sha256: string }> {
  const fetcher = opts.fetchImpl ?? fetch;
  const res = await fetcher(url);
  if (!res.ok) {
    throw new Error(
      `Failed to download plugin tarball "${url}": HTTP ${res.status} ${res.statusText}`,
    );
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  const actualSha = createHash('sha256').update(bytes).digest('hex');

  if (opts.sha256) {
    const expected = opts.sha256.trim().toLowerCase();
    if (actualSha !== expected) {
      throw new Error(
        `SHA-256 mismatch for "${url}": expected ${expected}, got ${actualSha}`,
      );
    }
  }

  if (opts.force && existsSync(opts.dir)) {
    rmSync(opts.dir, { recursive: true, force: true });
  }
  mkdirSync(opts.dir, { recursive: true });

  const archive = new Bun.Archive(bytes);
  const files = await archive.files();
  const entries = Array.from(files.entries());

  // Mirror `tar --strip-components=1` when every file shares one top-level folder.
  let stripPrefix = '';
  if (entries.length > 0) {
    const firstSegs = entries.map(([name]) => {
      const normalized = name.replace(/^\.\//, '').replace(/\\/g, '/');
      const idx = normalized.indexOf('/');
      return idx > 0 ? normalized.slice(0, idx + 1) : '';
    });
    const candidate = firstSegs[0] ?? '';
    if (candidate && firstSegs.every((seg) => seg === candidate)) {
      stripPrefix = candidate;
    }
  }

  const subPrefix = opts.subdir
    ? `${opts.subdir.replace(/^\/+|\/+$/g, '').replace(/\\/g, '/')}/`
    : '';

  for (const [rawName, file] of entries) {
    const normalized = rawName.replace(/^\.\//, '').replace(/\\/g, '/');
    let relPath =
      stripPrefix && normalized.startsWith(stripPrefix)
        ? normalized.slice(stripPrefix.length)
        : normalized;
    if (subPrefix) {
      if (!relPath.startsWith(subPrefix)) continue;
      relPath = relPath.slice(subPrefix.length);
    }
    if (!relPath || relPath.endsWith('/')) continue;

    const targetPath = resolve(opts.dir, relPath);
    if (!isInsideDir(opts.dir, targetPath)) {
      throw new Error(`Unsafe tarball entry path "${rawName}" in "${url}"`);
    }
    mkdirSync(dirname(targetPath), { recursive: true });
    await Bun.write(targetPath, file);
  }

  return { dir: opts.dir, sha256: actualSha };
}

export interface InstallAdapters {
  downloadGit?: (
    spec: string,
    opts: { dir: string; force: boolean; silent: boolean },
  ) => Promise<{ dir: string }>;
  downloadTarball?: (
    url: string,
    opts: { dir: string; sha256?: string; force?: boolean },
  ) => Promise<{ dir: string; sha256?: string }>;
}

export interface PluginInstallOptions {
  /** Install target scope (`global` by default, or `project` under `<cwd>/.exoproc`). */
  scope?: 'global' | 'project';
  cwd?: string;
  configPath?: string;
  pluginsDir?: string;
  /** Override inferred plugin name. */
  name?: string;
  /** Expected SHA-256 hex digest verified for tarball URLs. */
  sha256?: string;
  /** Automatically install missing `requires` dependencies. Defaults to `true`. */
  installDeps?: boolean;
  /** Reinstall even if already configured. Defaults to `false`. */
  force?: boolean;
  /** Suppress downloader output. Defaults to `true`. */
  silent?: boolean;
  /** Resolve aliases and fallback dependencies against this catalog. */
  catalog?: PluginCatalogEntry[];
  /** Simulate actions without modifying disk or config. */
  dryRun?: boolean;
  /** Optional progress callback for CLI output. */
  onProgress?: (message: string) => void;
  /** Optional adapters for testing offline without network access. */
  adapters?: InstallAdapters;
}

export interface InstalledPluginSummary {
  name: string;
  source: string;
  kind: PluginInstallSourceKind;
  version?: string;
  installDir?: string;
  sha256?: string;
  requires: string[];
  dependencyOf?: string;
}

export interface PluginInstallResult {
  configPath: string;
  pluginsDir: string;
  installed: InstalledPluginSummary[];
  enabled: string[];
  skipped: string[];
  dryRun: boolean;
}

function resolvePaths(options: {
  scope?: 'global' | 'project';
  cwd?: string;
  configPath?: string;
  pluginsDir?: string;
}): { configPath: string; pluginsDir: string; searchDirs: string[] } {
  const isProject = options.scope === 'project';
  const configPath =
    options.configPath ??
    (isProject
      ? getProjectPluginsConfigPath(options.cwd)
      : getGlobalPluginsConfigPath());
  const pluginsDir =
    options.pluginsDir ??
    (isProject ? getProjectPluginsDir(options.cwd) : getGlobalPluginsDir());
  const globalDir = getGlobalPluginsDir();
  const searchDirs =
    pluginsDir === globalDir ? [pluginsDir] : [pluginsDir, globalDir];
  return { configPath, pluginsDir, searchDirs };
}

/**
 * Installs a self-contained Exoproc plugin from a GitHub/git spec (`giget`),
 * a release `.tar.gz` URL (with optional SHA-256 verification), or a local
 * directory — zero `npm`, zero `bun add`, zero `node_modules` required.
 * Automatically resolves and installs missing `requires` plugin dependencies.
 */
export async function installPlugin(
  inputSpec: string,
  options: PluginInstallOptions = {},
): Promise<PluginInstallResult> {
  const { configPath, pluginsDir, searchDirs } = resolvePaths(options);
  const catalog = options.catalog ?? DEFAULT_PLUGIN_CATALOG;
  const silent = options.silent ?? true;
  const installDeps = options.installDeps ?? true;
  const dryRun = options.dryRun ?? false;
  const log = options.onProgress ?? (() => {});
  const adapters = options.adapters ?? {};

  const installed: InstalledPluginSummary[] = [];
  const enabled: string[] = [];
  const skipped: string[] = [];
  const visited = new Set<string>();

  const readCurrentEntries = () =>
    options.configPath
      ? readPluginsConfig(options.configPath).plugins
      : resolveConfiguredPlugins({ cwd: options.cwd });

  const installOne = async (
    rawSpec: string,
    explicitName: string | undefined,
    expectedSha: string | undefined,
    dependencyOf: string | undefined,
  ): Promise<void> => {
    const { spec, catalogEntry } = resolvePluginSpec(rawSpec, catalog);
    const kind = classifyPluginSource(spec);
    const guardKey = `${kind}:${spec}`;
    if (visited.has(guardKey)) return;
    visited.add(guardKey);

    const existingEntries = readCurrentEntries();
    const candidateName =
      explicitName ||
      catalogEntry?.name ||
      (kind === 'local' ? inferPluginName(spec) : inferRemoteName(spec));

    if (!options.force && dependencyOf) {
      const existing = existingEntries.find((e) => e.name === candidateName);
      if (existing?.enabled) {
        skipped.push(existing.name);
        return;
      }
      if (existing && !existing.enabled) {
        if (!dryRun) {
          setPluginEnabled(configPath, existing.name, true);
        }
        enabled.push(existing.name);
        log(`Enabled required plugin "${existing.name}"`);
        return;
      }
    }

    let storedSource = spec;
    let installDir: string | undefined;
    let recordedSha = expectedSha ?? catalogEntry?.sha256;
    let loaded: ExoprocPlugin | null = null;
    let manifest: PluginPackageManifest | null = null;

    if (dryRun) {
      log(`[dry-run] Would install (${kind}) ${spec} into ${pluginsDir}`);
      const reqs = catalogEntry?.requires ?? [];
      installed.push({
        name: candidateName,
        source: spec,
        kind,
        requires: reqs,
        ...(recordedSha ? { sha256: recordedSha } : {}),
        ...(dependencyOf ? { dependencyOf } : {}),
      });
      if (installDeps) {
        for (const dep of reqs) {
          await installOne(dep, dep, undefined, candidateName);
        }
      }
      return;
    }

    if (kind === 'local') {
      storedSource = spec.startsWith('file://')
        ? spec
        : resolve(options.cwd ?? process.cwd(), spec);
      const localDir = storedSource.startsWith('file://') ? null : storedSource;
      manifest = readManifest(localDir);
      loaded = await loadPluginFromSource(storedSource, {
        searchDirs,
        cwd: options.cwd,
      }).catch(() => null);
    } else if (kind === 'tarball') {
      const targetDir = join(
        pluginsDir,
        sanitizeDirName(candidateName || inferRemoteName(spec)),
      );
      mkdirSync(pluginsDir, { recursive: true });
      log(`Downloading plugin tarball "${spec}"...`);
      const res = adapters.downloadTarball
        ? await adapters.downloadTarball(spec, {
            dir: targetDir,
            sha256: recordedSha,
            force: true,
          })
        : await downloadAndExtractTarball(spec, {
            dir: targetDir,
            sha256: recordedSha,
            force: true,
          });
      installDir = res.dir;
      if (res.sha256) recordedSha = res.sha256;
      manifest = readManifest(installDir);
      loaded = await loadPluginFromSource(spec, {
        installDir,
        searchDirs,
        cwd: options.cwd,
      });
    } else {
      const targetDir = join(
        pluginsDir,
        sanitizeDirName(candidateName || inferRemoteName(spec)),
      );
      mkdirSync(pluginsDir, { recursive: true });
      log(`Downloading plugin "${spec}"...`);
      const res = adapters.downloadGit
        ? await adapters.downloadGit(spec, {
            dir: targetDir,
            force: true,
            silent,
          })
        : await downloadGitTemplate(spec, {
            dir: targetDir,
            force: true,
          });
      installDir = res.dir;
      manifest = readManifest(installDir);
      loaded = await loadPluginFromSource(spec, {
        installDir,
        searchDirs,
        cwd: options.cwd,
      });
    }

    const finalName = explicitName || loaded?.name || candidateName;
    const finalVersion = loaded?.version ?? manifest?.version;
    const reqs = Array.from(
      new Set([...(loaded?.requires ?? []), ...(catalogEntry?.requires ?? [])]),
    );

    const entry: ExoprocPluginEntry = {
      name: finalName,
      source: storedSource,
      enabled: true,
      managed: kind,
      ...(finalVersion ? { version: finalVersion } : {}),
      ...(installDir ? { installDir } : {}),
      ...(recordedSha ? { sha256: recordedSha } : {}),
    };
    upsertPluginEntry(configPath, entry);

    installed.push({
      name: finalName,
      source: storedSource,
      kind,
      requires: reqs,
      ...(finalVersion ? { version: finalVersion } : {}),
      ...(installDir ? { installDir } : {}),
      ...(recordedSha ? { sha256: recordedSha } : {}),
      ...(dependencyOf ? { dependencyOf } : {}),
    });

    if (installDeps && reqs.length > 0) {
      for (const dep of reqs) {
        const currentEntries = readCurrentEntries();
        const existingDep = currentEntries.find((e) => e.name === dep);
        if (existingDep?.enabled) {
          skipped.push(dep);
          continue;
        }
        if (existingDep && !existingDep.enabled) {
          setPluginEnabled(configPath, dep, true);
          enabled.push(dep);
          log(`Enabled required plugin "${dep}"`);
          continue;
        }
        const declaredSource = manifest?.exoproc?.dependencies?.[dep];
        const catalogDep = resolveCatalogEntry(dep, catalog);
        const depSource = declaredSource ?? catalogDep?.source;
        if (!depSource) {
          throw new Error(
            `Plugin "${finalName}" requires "${dep}", but no install source was found in package.json (exoproc.dependencies.${dep}) or plugin catalog. Install "${dep}" manually with \`exoproc plugin install <source>\`.`,
          );
        }
        log(`Resolving required plugin "${dep}" -> ${depSource}`);
        await installOne(depSource, dep, catalogDep?.sha256, finalName);
      }
    }
  };

  await installOne(inputSpec, options.name, options.sha256, undefined);

  return {
    configPath,
    pluginsDir,
    installed,
    enabled,
    skipped,
    dryRun,
  };
}

export interface PluginUninstallOptions {
  scope?: 'global' | 'project';
  cwd?: string;
  configPath?: string;
  pluginsDir?: string;
}

export async function uninstallPlugin(
  name: string,
  options: PluginUninstallOptions = {},
): Promise<{
  removed: boolean;
  cleaned: boolean;
  entry?: ExoprocPluginEntry;
  configPath: string;
}> {
  const { configPath, pluginsDir } = resolvePaths(options);
  const cfg = readPluginsConfig(configPath);
  const entry = cfg.plugins.find((p) => p.name === name);
  if (!entry) {
    return { removed: false, cleaned: false, configPath };
  }

  let cleaned = false;
  if (
    (entry.managed === 'git' || entry.managed === 'tarball') &&
    entry.installDir &&
    isInsideDir(pluginsDir, entry.installDir) &&
    existsSync(entry.installDir)
  ) {
    rmSync(entry.installDir, { recursive: true, force: true });
    cleaned = true;
  }

  const { removed } = removePluginEntry(configPath, name);
  return { removed, cleaned, entry, configPath };
}

export interface PluginUpdateResult {
  updated: Array<{ name: string; source: string; version?: string }>;
  skipped: Array<{ name: string; reason: string }>;
}

export async function updatePlugins(
  targetName: string | undefined,
  options: Omit<
    PluginInstallOptions,
    'name' | 'installDeps' | 'dryRun' | 'sha256'
  > = {},
): Promise<PluginUpdateResult> {
  const { configPath, pluginsDir, searchDirs } = resolvePaths(options);
  const cfg = readPluginsConfig(configPath);
  const targets = targetName
    ? cfg.plugins.filter((p) => p.name === targetName)
    : cfg.plugins;

  if (targetName && targets.length === 0) {
    throw new Error(`Plugin "${targetName}" not found in ${configPath}.`);
  }

  const updated: PluginUpdateResult['updated'] = [];
  const skipped: PluginUpdateResult['skipped'] = [];
  const silent = options.silent ?? true;
  const adapters = options.adapters ?? {};
  const log = options.onProgress ?? (() => {});

  for (const entry of targets) {
    const kind = entry.managed ?? classifyPluginSource(entry.source);
    if (kind === 'local') {
      skipped.push({
        name: entry.name,
        reason: 'local path (edits apply live)',
      });
      continue;
    }

    const targetDir =
      entry.installDir ?? join(pluginsDir, sanitizeDirName(entry.name));
    mkdirSync(pluginsDir, { recursive: true });

    let nextSha = entry.sha256;
    if (kind === 'tarball') {
      log(`Updating tarball plugin "${entry.name}" (${entry.source})...`);
      const res = adapters.downloadTarball
        ? await adapters.downloadTarball(entry.source, {
            dir: targetDir,
            sha256: entry.sha256,
            force: true,
          })
        : await downloadAndExtractTarball(entry.source, {
            dir: targetDir,
            sha256: entry.sha256,
            force: true,
          });
      if (res.sha256) nextSha = res.sha256;
    } else {
      log(`Updating git plugin "${entry.name}" (${entry.source})...`);
      if (adapters.downloadGit) {
        await adapters.downloadGit(entry.source, {
          dir: targetDir,
          force: true,
          silent,
        });
      } else {
        await downloadGitTemplate(entry.source, {
          dir: targetDir,
          force: true,
        });
      }
    }

    const manifest = readManifest(targetDir);
    const nextVersion =
      manifest?.version ??
      (
        await loadPluginFromSource(entry.source, {
          installDir: targetDir,
          searchDirs,
          cwd: options.cwd,
        }).catch(() => null)
      )?.version;

    upsertPluginEntry(configPath, {
      ...entry,
      managed: kind,
      installDir: targetDir,
      ...(nextVersion ? { version: nextVersion } : {}),
      ...(nextSha ? { sha256: nextSha } : {}),
    });
    updated.push({
      name: entry.name,
      source: entry.source,
      ...(nextVersion ? { version: nextVersion } : {}),
    });
  }

  return { updated, skipped };
}
