import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { ExoprocPluginEntry, ExoprocPluginsConfig } from './types.js';

export function getExoprocConfigDir(): string {
  if (process.platform === 'win32') {
    const appData =
      process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
    return join(appData, 'exoproc');
  }
  const xdg = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(xdg, 'exoproc');
}

export function getExoprocCacheDir(): string {
  if (process.platform === 'win32') {
    const local =
      process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    return join(local, 'exoproc', 'cache');
  }
  const xdg = process.env.XDG_CACHE_HOME || join(homedir(), '.cache');
  return join(xdg, 'exoproc');
}

export function getExoprocDataDir(): string {
  if (process.platform === 'win32') {
    const local =
      process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    return join(local, 'exoproc');
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'exoproc');
  }
  const xdg = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  return join(xdg, 'exoproc');
}

export function getGlobalPluginsDir(): string {
  return join(getExoprocDataDir(), 'plugins');
}

export function getProjectPluginsDir(cwd = process.cwd()): string {
  return join(cwd, '.exoproc', 'plugins');
}

export function getGlobalPluginsConfigPath(): string {
  return join(getExoprocConfigDir(), 'plugins.json');
}

export function getProjectPluginsConfigPath(cwd = process.cwd()): string {
  return join(cwd, '.exoproc', 'plugins.json');
}

function normalizeEntry(
  raw: Partial<ExoprocPluginEntry>,
): ExoprocPluginEntry | null {
  if (typeof raw?.name !== 'string' || !raw.name.trim()) return null;
  if (typeof raw?.source !== 'string' || !raw.source.trim()) return null;
  const managed =
    raw.managed === 'git' ||
    raw.managed === 'tarball' ||
    raw.managed === 'local'
      ? raw.managed
      : undefined;
  return {
    name: raw.name.trim(),
    source: raw.source.trim(),
    enabled: raw.enabled !== false,
    ...(typeof raw.version === 'string' && raw.version.trim()
      ? { version: raw.version.trim() }
      : {}),
    ...(managed ? { managed } : {}),
    ...(typeof raw.installDir === 'string' && raw.installDir.trim()
      ? { installDir: raw.installDir.trim() }
      : {}),
    ...(typeof raw.sha256 === 'string' && raw.sha256.trim()
      ? { sha256: raw.sha256.trim().toLowerCase() }
      : {}),
    ...(raw.options && typeof raw.options === 'object'
      ? { options: raw.options }
      : {}),
  };
}

export function readPluginsConfig(filePath: string): ExoprocPluginsConfig {
  if (!existsSync(filePath)) {
    return { version: 1, plugins: [] };
  }
  try {
    const parsed = JSON.parse(
      readFileSync(filePath, 'utf8'),
    ) as Partial<ExoprocPluginsConfig>;
    const plugins = Array.isArray(parsed.plugins)
      ? parsed.plugins
          .map((e) => normalizeEntry(e))
          .filter((e): e is ExoprocPluginEntry => e !== null)
      : [];
    return { version: 1, plugins };
  } catch {
    return { version: 1, plugins: [] };
  }
}

export function writePluginsConfig(
  filePath: string,
  config: ExoprocPluginsConfig,
): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
}

/**
 * Loads global `~/.config/exoproc/plugins.json` merged with optional project-local
 * `<cwd>/.exoproc/plugins.json` (project entries override global by `name`).
 * Relative local paths are resolved against the config file directory.
 */
export function resolveConfiguredPlugins(
  options: {
    cwd?: string;
    globalPath?: string;
    projectPath?: string;
  } = {},
): ExoprocPluginEntry[] {
  const globalPath = options.globalPath ?? getGlobalPluginsConfigPath();
  const projectPath =
    options.projectPath ?? getProjectPluginsConfigPath(options.cwd);

  const resolveSource = (source: string, configPath: string): string => {
    if (
      source.startsWith('./') ||
      source.startsWith('../') ||
      isAbsolute(source)
    ) {
      return resolve(dirname(configPath), source);
    }
    return source;
  };

  const merged = new Map<string, ExoprocPluginEntry>();
  for (const entry of readPluginsConfig(globalPath).plugins) {
    merged.set(entry.name, {
      ...entry,
      source: resolveSource(entry.source, globalPath),
    });
  }
  for (const entry of readPluginsConfig(projectPath).plugins) {
    merged.set(entry.name, {
      ...entry,
      source: resolveSource(entry.source, projectPath),
    });
  }
  return Array.from(merged.values());
}

export function inferPluginName(source: string): string {
  const trimmed = source.trim().replace(/[\\/]+$/, '');
  const base = trimmed.split(/[\\/]/).pop() || trimmed;
  return base
    .replace(/\.(?:[cm]?ts|[cm]?js)$/i, '')
    .replace(/^@[^/]+\//, '')
    .replace(/^exoproc-plugin-/, '')
    .replace(/^exoproc-/, '');
}

export function upsertPluginEntry(
  filePath: string,
  entry: ExoprocPluginEntry,
): ExoprocPluginsConfig {
  const cfg = readPluginsConfig(filePath);
  const idx = cfg.plugins.findIndex((p) => p.name === entry.name);
  if (idx >= 0) {
    cfg.plugins[idx] = entry;
  } else {
    cfg.plugins.push(entry);
  }
  writePluginsConfig(filePath, cfg);
  return cfg;
}

export function removePluginEntry(
  filePath: string,
  name: string,
): { removed: boolean; config: ExoprocPluginsConfig } {
  const cfg = readPluginsConfig(filePath);
  const before = cfg.plugins.length;
  cfg.plugins = cfg.plugins.filter((p) => p.name !== name);
  const removed = cfg.plugins.length !== before;
  if (removed) writePluginsConfig(filePath, cfg);
  return { removed, config: cfg };
}

export function setPluginEnabled(
  filePath: string,
  name: string,
  enabled: boolean,
): { updated: boolean; config: ExoprocPluginsConfig } {
  const cfg = readPluginsConfig(filePath);
  const target = cfg.plugins.find((p) => p.name === name);
  if (!target) return { updated: false, config: cfg };
  target.enabled = enabled;
  writePluginsConfig(filePath, cfg);
  return { updated: true, config: cfg };
}
