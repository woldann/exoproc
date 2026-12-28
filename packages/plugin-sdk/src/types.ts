import type { z } from 'zod';

export interface ExoprocLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  debug(message: string): void;
}

export interface ExoprocPluginEventBus {
  on(event: string, listener: (...args: unknown[]) => void): void;
  off(event: string, listener: (...args: unknown[]) => void): void;
  emit(event: string, ...args: unknown[]): void;
}

export interface ExoprocMcpToolDefinition {
  name: string;
  description: string;
  schema: Record<string, z.ZodTypeAny>;
  handler: (args: any) => Promise<unknown> | unknown;
  /** When true, handler returns a pre-formatted MCP `{ content }` object (e.g. image blocks). */
  raw?: boolean;
}

export interface ExoprocMcpRegistrar {
  registerTool(def: ExoprocMcpToolDefinition): void;
  register(
    name: string,
    description: string,
    schema: Record<string, z.ZodTypeAny>,
    handler: (args: any) => Promise<unknown> | unknown,
  ): void;
  registerImage(
    name: string,
    description: string,
    schema: Record<string, z.ZodTypeAny>,
    handler: (args: any) => Promise<unknown> | unknown,
  ): void;
  addInstructions(lines: string | string[]): void;
}

export interface ExoprocCliCommand {
  name: string;
  summary: string;
  run: (argv: string[], ctx: ExoprocPluginContext) => Promise<void> | void;
}

export interface ExoprocCliRegistrar {
  registerCommand(command: ExoprocCliCommand): void;
}

export interface ExoprocPluginContext {
  readonly hostVersion: string;
  readonly platform: NodeJS.Platform;
  readonly configDir: string;
  readonly cacheDir: string;
  readonly logger: ExoprocLogger;
  readonly events: ExoprocPluginEventBus;
  /** Returns another loaded plugin's public `api` object, or `undefined` if absent. */
  getPlugin<T = unknown>(name: string): T | undefined;
  /** Returns another loaded plugin's public `api` object, throwing if missing. */
  requirePlugin<T = unknown>(name: string): T;
  /** Lists names of all loaded plugins in topological load order. */
  listPlugins(): string[];
  /** Returns a host-provided service (e.g. `'exoproc.core'`) if registered. */
  getService<T = unknown>(name: string): T | undefined;
  /** Returns a host-provided service, throwing if not registered. */
  requireService<T = unknown>(name: string): T;
  /** Registers a cleanup hook run in reverse order on host shutdown. */
  onDispose(fn: () => void | Promise<void>): void;
}

/**
 * Contract implemented by every Exoproc plugin (e.g. `java`, `minecraft`).
 *
 * Plugins may declare dependencies on other plugins via `requires` (e.g.
 * `requires: ['java']`). The host validates existence, detects cycles, resolves
 * topological load order, executes `setup(ctx)` first so each plugin can expose
 * its typed `api`, and only then registers MCP tools / CLI commands.
 */
export interface ExoprocPlugin<TApi = unknown> {
  /** Unique plugin identifier (e.g. `'java'`, `'minecraft'`). */
  name: string;
  /** Semver string (e.g. `'0.1.0'`). */
  version: string;
  /** Optional short description shown in `exoproc plugin list`. */
  description?: string;
  /** Plugin names that must be loaded and initialized before this plugin. */
  requires?: string[];
  /** Optional MCP briefing lines appended when this plugin is active. */
  instructions?: string[];
  /** Optional directory containing `SKILL.md` folders for `exoproc setup`. */
  skillsDir?: string;
  /** Optional semver range restricting compatible Exoproc host versions (checked via `Bun.semver`). */
  engines?: {
    exoproc?: string;
    bun?: string;
  };
  /** Optional typed runtime API exposed to dependent plugins via `ctx.requirePlugin(name)`. */
  api?: TApi;
  /** Called once in dependency order before MCP/CLI registration. Can return or override `api`. */
  setup?(ctx: ExoprocPluginContext): TApi | void | Promise<TApi | void>;
  /** Registers MCP tools and instructions onto the host MCP server. */
  registerMcp?(mcp: ExoprocMcpRegistrar, ctx: ExoprocPluginContext): void;
  /** Registers CLI subcommands onto the `exoproc` CLI. */
  registerCli?(cli: ExoprocCliRegistrar, ctx: ExoprocPluginContext): void;
  /** Called in reverse dependency order on shutdown. */
  dispose?(): void | Promise<void>;
}

/** Identity helper providing full TypeScript inference when authoring plugins. */
export function defineExoprocPlugin<TApi = unknown>(
  plugin: ExoprocPlugin<TApi>,
): ExoprocPlugin<TApi> {
  return plugin;
}

export type PluginInstallSourceKind = 'git' | 'tarball' | 'local';

export interface ExoprocPluginEntry {
  /** Unique alias or plugin name used for enable/disable/remove. */
  name: string;
  /** Git spec (`"gh:owner/repo/subdir"`), tarball URL, or local path. */
  source: string;
  /** Whether the plugin should load automatically. Defaults to `true`. */
  enabled: boolean;
  /** Installed semver version recorded at install/update time. */
  version?: string;
  /** How Exoproc manages this plugin (`git` via giget, `tarball`, or `local`). */
  managed?: PluginInstallSourceKind;
  /** Managed install directory for `git` / `tarball` plugins. */
  installDir?: string;
  /** Optional expected SHA-256 hex digest verified on tarball downloads. */
  sha256?: string;
  /** Optional plugin-specific options forwarded later if needed. */
  options?: Record<string, unknown>;
}

export interface PluginCatalogEntry {
  /** Short canonical plugin name (e.g. `'java'`, `'minecraft'`). */
  name: string;
  /** Default installable source (`gh:` repo spec or release `.tar.gz` URL). */
  source: string;
  /** Human-readable summary shown in `exoproc plugin catalog`. */
  description: string;
  /** Optional expected SHA-256 hex digest for tarball releases. */
  sha256?: string;
  /** Known plugin dependencies required before this plugin loads. */
  requires?: string[];
}

export interface PluginPackageManifest {
  name?: string;
  version?: string;
  main?: string;
  exports?: Record<string, unknown>;
  dependencies?: Record<string, string>;
  exoproc?: {
    /** Map of required plugin name -> installable package/git source. */
    dependencies?: Record<string, string>;
    /** Optional semver range restricting compatible Exoproc host versions. */
    compatibility?: string;
  };
}

export interface ExoprocPluginsConfig {
  version: 1;
  plugins: ExoprocPluginEntry[];
}

export interface LoadedExoprocPlugin<TApi = unknown> {
  plugin: ExoprocPlugin<TApi>;
  api: TApi | undefined;
  source?: string;
}

export interface PluginDoctorReport {
  name: string;
  source: string;
  enabled: boolean;
  status: 'ok' | 'disabled' | 'error';
  version?: string;
  requires?: string[];
  error?: string;
}
