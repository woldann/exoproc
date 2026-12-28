import { EventEmitter } from 'node:events';
import { getExoprocCacheDir, getExoprocConfigDir } from './config.js';
import { isHostVersionCompatible } from './host-modules.js';
import type {
  ExoprocCliCommand,
  ExoprocCliRegistrar,
  ExoprocLogger,
  ExoprocMcpRegistrar,
  ExoprocPlugin,
  ExoprocPluginContext,
  ExoprocPluginEventBus,
  LoadedExoprocPlugin,
} from './types.js';

const defaultLogger: ExoprocLogger = {
  info: (m) => console.error(`[exoproc:plugin] ${m}`),
  warn: (m) => console.error(`[exoproc:plugin:warn] ${m}`),
  error: (m) => console.error(`[exoproc:plugin:error] ${m}`),
  debug: () => {},
};

/**
 * Validates plugin uniqueness, missing `requires`, and dependency cycles, then
 * returns plugins ordered so every dependency precedes its dependents.
 */
export function resolvePluginOrder(
  plugins: ExoprocPlugin[],
  disabledNames: Set<string> = new Set(),
): ExoprocPlugin[] {
  const byName = new Map<string, ExoprocPlugin>();
  for (const p of plugins) {
    if (byName.has(p.name)) {
      throw new Error(`Duplicate Exoproc plugin name "${p.name}".`);
    }
    byName.set(p.name, p);
  }

  const state = new Map<string, 'visiting' | 'visited'>();
  const stack: string[] = [];
  const ordered: ExoprocPlugin[] = [];

  const visit = (name: string) => {
    const cur = state.get(name);
    if (cur === 'visited') return;
    if (cur === 'visiting') {
      const start = stack.indexOf(name);
      const cycle = [...stack.slice(start), name].join(' -> ');
      throw new Error(`Circular Exoproc plugin dependency: ${cycle}`);
    }
    const plugin = byName.get(name);
    if (!plugin) return;

    state.set(name, 'visiting');
    stack.push(name);
    for (const dep of plugin.requires ?? []) {
      if (disabledNames.has(dep)) {
        throw new Error(
          `Plugin "${name}" requires disabled plugin "${dep}". Enable "${dep}" first.`,
        );
      }
      if (!byName.has(dep)) {
        throw new Error(
          `Plugin "${name}" requires missing plugin "${dep}". Install it with \`exoproc plugin install ${dep}\`.`,
        );
      }
      visit(dep);
    }
    stack.pop();
    state.set(name, 'visited');
    ordered.push(plugin);
  };

  for (const p of plugins) {
    visit(p.name);
  }
  return ordered;
}

export interface PluginHostOptions {
  hostVersion?: string;
  configDir?: string;
  cacheDir?: string;
  logger?: ExoprocLogger;
  /** Host-provided services exposed to plugins via `ctx.getService(name)`. */
  services?: Record<string, unknown>;
}

/**
 * Manages plugin lifecycle: topological dependency ordering (`requires`),
 * shared typed service lookup (`getPlugin` / `requirePlugin`), MCP/CLI
 * registration, and reverse-order disposal.
 */
export class PluginHost {
  public readonly hostVersion: string;
  public readonly configDir: string;
  public readonly cacheDir: string;
  public readonly logger: ExoprocLogger;
  public readonly events: ExoprocPluginEventBus;

  private readonly loaded = new Map<string, LoadedExoprocPlugin>();
  private readonly loadOrder: string[] = [];
  private readonly cleanups: Array<() => void | Promise<void>> = [];
  private readonly services = new Map<string, unknown>();
  private readonly context: ExoprocPluginContext;

  constructor(options: PluginHostOptions = {}) {
    this.hostVersion = options.hostVersion ?? '0.0.0';
    this.configDir = options.configDir ?? getExoprocConfigDir();
    this.cacheDir = options.cacheDir ?? getExoprocCacheDir();
    this.logger = options.logger ?? defaultLogger;
    for (const [key, val] of Object.entries(options.services ?? {})) {
      this.services.set(key, val);
    }

    const emitter = new EventEmitter();
    this.events = {
      on: (event, listener) => {
        emitter.on(event, listener);
      },
      off: (event, listener) => {
        emitter.off(event, listener);
      },
      emit: (event, ...args) => {
        emitter.emit(event, ...args);
      },
    };

    this.context = {
      hostVersion: this.hostVersion,
      platform: process.platform,
      configDir: this.configDir,
      cacheDir: this.cacheDir,
      logger: this.logger,
      events: this.events,
      getPlugin: <T = unknown>(name: string) =>
        this.loaded.get(name)?.api as T | undefined,
      requirePlugin: <T = unknown>(name: string) => {
        const entry = this.loaded.get(name);
        if (!entry) {
          throw new Error(`Required Exoproc plugin "${name}" is not loaded.`);
        }
        return entry.api as T;
      },
      listPlugins: () => [...this.loadOrder],
      getService: <T = unknown>(name: string) =>
        this.services.get(name) as T | undefined,
      requireService: <T = unknown>(name: string) => {
        if (!this.services.has(name)) {
          throw new Error(
            `Required Exoproc host service "${name}" is not available.`,
          );
        }
        return this.services.get(name) as T;
      },
      onDispose: (fn) => {
        this.cleanups.push(fn);
      },
    };
  }

  public registerService(name: string, service: unknown): void {
    this.services.set(name, service);
  }

  public getContext(): ExoprocPluginContext {
    return this.context;
  }

  public getLoaded(): LoadedExoprocPlugin[] {
    return this.loadOrder
      .map((name) => this.loaded.get(name))
      .filter((e): e is LoadedExoprocPlugin => Boolean(e));
  }

  public initializeSync(
    plugins: ExoprocPlugin[],
    options: {
      disabledNames?: Set<string>;
      sources?: Map<string, string>;
    } = {},
  ): LoadedExoprocPlugin[] {
    const ordered = resolvePluginOrder(plugins, options.disabledNames);
    for (const plugin of ordered) {
      if (this.loaded.has(plugin.name)) {
        throw new Error(`Plugin "${plugin.name}" is already initialized.`);
      }
      if (
        this.hostVersion !== '0.0.0' &&
        plugin.engines?.exoproc &&
        !isHostVersionCompatible(this.hostVersion, plugin.engines.exoproc)
      ) {
        throw new Error(
          `Plugin "${plugin.name}" requires exoproc "${plugin.engines.exoproc}", current host is "${this.hostVersion}".`,
        );
      }
      const returned = plugin.setup ? plugin.setup(this.context) : undefined;
      if (
        returned &&
        typeof (returned as Promise<unknown>).then === 'function'
      ) {
        throw new Error(
          `Plugin "${plugin.name}" returned a Promise from setup(); use createMcpServerAsync() / host.initialize().`,
        );
      }
      const api = returned !== undefined ? returned : plugin.api;
      this.loaded.set(plugin.name, {
        plugin,
        api,
        source: options.sources?.get(plugin.name),
      });
      this.loadOrder.push(plugin.name);
      this.logger.debug(`Loaded plugin "${plugin.name}@${plugin.version}"`);
    }
    return this.getLoaded();
  }

  public async initialize(
    plugins: ExoprocPlugin[],
    options: {
      disabledNames?: Set<string>;
      sources?: Map<string, string>;
    } = {},
  ): Promise<LoadedExoprocPlugin[]> {
    const ordered = resolvePluginOrder(plugins, options.disabledNames);
    for (const plugin of ordered) {
      if (this.loaded.has(plugin.name)) {
        throw new Error(`Plugin "${plugin.name}" is already initialized.`);
      }
      if (
        this.hostVersion !== '0.0.0' &&
        plugin.engines?.exoproc &&
        !isHostVersionCompatible(this.hostVersion, plugin.engines.exoproc)
      ) {
        throw new Error(
          `Plugin "${plugin.name}" requires exoproc "${plugin.engines.exoproc}", current host is "${this.hostVersion}".`,
        );
      }
      const returned = plugin.setup
        ? await plugin.setup(this.context)
        : undefined;
      const api = returned !== undefined ? returned : plugin.api;
      this.loaded.set(plugin.name, {
        plugin,
        api,
        source: options.sources?.get(plugin.name),
      });
      this.loadOrder.push(plugin.name);
      this.logger.debug(`Loaded plugin "${plugin.name}@${plugin.version}"`);
    }
    return this.getLoaded();
  }

  public registerMcp(mcp: ExoprocMcpRegistrar): void {
    for (const entry of this.getLoaded()) {
      if (entry.plugin.instructions?.length) {
        mcp.addInstructions(entry.plugin.instructions);
      }
      entry.plugin.registerMcp?.(mcp, this.context);
    }
  }

  public registerCli(): Map<string, ExoprocCliCommand> {
    const commands = new Map<string, ExoprocCliCommand>();
    const registrar: ExoprocCliRegistrar = {
      registerCommand: (cmd) => {
        commands.set(cmd.name, cmd);
      },
    };
    for (const entry of this.getLoaded()) {
      entry.plugin.registerCli?.(registrar, this.context);
    }
    return commands;
  }

  public collectSkillDirs(): string[] {
    const dirs: string[] = [];
    for (const entry of this.getLoaded()) {
      if (entry.plugin.skillsDir) dirs.push(entry.plugin.skillsDir);
    }
    return dirs;
  }

  public async dispose(): Promise<void> {
    while (this.cleanups.length > 0) {
      const fn = this.cleanups.pop();
      try {
        await fn?.();
      } catch (err) {
        this.logger.error(
          `Plugin cleanup error: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    for (let i = this.loadOrder.length - 1; i >= 0; i--) {
      const name = this.loadOrder[i]!;
      const entry = this.loaded.get(name);
      if (entry?.plugin.dispose) {
        try {
          await entry.plugin.dispose();
        } catch (err) {
          this.logger.error(
            `Failed to dispose plugin "${name}": ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
    this.loaded.clear();
    this.loadOrder.length = 0;
  }
}
