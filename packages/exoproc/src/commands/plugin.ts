import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  fetchPluginCatalog,
  getGlobalPluginsConfigPath,
  getGlobalPluginsDir,
  getProjectPluginsConfigPath,
  inferPluginName,
  installPlugin,
  loadPluginFromSource,
  readPluginsConfig,
  resolveConfiguredPlugins,
  resolvePluginOrder,
  scaffoldPlugin,
  setPluginEnabled,
  uninstallPlugin,
  updatePlugins,
  upsertPluginEntry,
  type ExoprocPlugin,
  type PluginDoctorReport,
} from 'exoproc-plugin-sdk';

import { ensureExoprocHostModules } from '../host-modules.js';

function printUsage(): void {
  console.log(`Usage: exoproc plugin <subcommand> [options]

Subcommands:
  install <source> [--name <id>] [--sha256 <hex>] [--project] [--no-deps] [--force] [--dry-run]
                                    Install from alias, gh:owner/repo/subdir, .tar.gz URL, or local path
  uninstall <name> [--project]      Remove a plugin and clean managed files (alias: remove, rm)
  update [name] [--project]         Update installed git/tarball plugins (alias: up)
  catalog [--url <url>] [--json]    List official or remote marketplace plugins
  search [query] [--url <url>]      Search available plugins
  info <name> [--json]              Inspect metadata, requires, sha256, and skillsDir
  init <dir> [--name <id>] [--requires <a,b>] [--no-skill]
                                    Scaffold a new standalone plugin project
  list [--json]                     Show configured plugins (global + project)
  add <path> [--name <id>] [--project]
                                    Register a local plugin directory or single .ts/.js file
  enable <name> [--project]         Enable a configured plugin
  disable <name> [--project]        Disable a configured plugin
  doctor [--json]                   Validate plugin loading & dependency graph
`);
}

function parsePluginArgs(raw: string[]) {
  return parseArgs({
    args: raw,
    allowPositionals: true,
    strict: false,
    options: {
      json: { type: 'boolean', default: false },
      project: { type: 'boolean', default: false },
      'no-deps': { type: 'boolean', default: false },
      'no-skill': { type: 'boolean', default: false },
      force: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      verbose: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
      name: { type: 'string' },
      sha256: { type: 'string' },
      url: { type: 'string' },
      requires: { type: 'string' },
      description: { type: 'string' },
    },
  });
}

function strFlag(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

export async function commandPlugin(args: string[]): Promise<void> {
  ensureExoprocHostModules();
  const { values, positionals } = parsePluginArgs(args);
  const sub = positionals[0] ?? 'list';
  const target = positionals[1];
  const isJson = Boolean(values.json);
  const isProject = Boolean(values.project);
  const configPath = isProject
    ? getProjectPluginsConfigPath()
    : getGlobalPluginsConfigPath();
  const print = (data: unknown, text: () => void) =>
    isJson ? console.log(JSON.stringify(data, null, 2)) : text();

  if (values.help || sub === 'help') {
    printUsage();
    return;
  }

  const handlers: Record<string, () => Promise<void>> = {
    catalog: async () => {
      const all = await fetchPluginCatalog(strFlag(values.url));
      const query = sub === 'search' ? target?.toLowerCase() : undefined;
      const items = query
        ? all.filter(
            (c) =>
              c.name.toLowerCase().includes(query) ||
              c.description.toLowerCase().includes(query) ||
              c.source.toLowerCase().includes(query),
          )
        : all;
      print({ plugins: items }, () => {
        if (items.length === 0) {
          console.log(
            query
              ? `No plugins matched "${query}".`
              : 'No plugins available in catalog.',
          );
          return;
        }
        console.log(
          query
            ? `Exoproc Plugins matching "${query}":`
            : 'Official Exoproc Plugins:',
        );
        for (const c of items) {
          const req = c.requires?.length
            ? ` (requires: ${c.requires.join(', ')})`
            : '';
          console.log(`  ${c.name.padEnd(12)} ${c.source}${req}`);
          console.log(`               ${c.description}`);
        }
      });
    },

    info: async () => {
      if (!target) throw new Error('Specify plugin name to inspect.');
      const entry = resolveConfiguredPlugins().find((e) => e.name === target);
      if (!entry) throw new Error(`Plugin "${target}" is not configured.`);
      const loaded = entry.enabled
        ? await loadPluginFromSource(entry.source, {
            ...(entry.installDir ? { installDir: entry.installDir } : {}),
          }).catch(() => null)
        : null;
      const info = {
        name: entry.name,
        enabled: entry.enabled,
        version: loaded?.version ?? entry.version,
        managed: entry.managed,
        source: entry.source,
        installDir: entry.installDir,
        sha256: entry.sha256,
        description: loaded?.description,
        requires: loaded?.requires ?? [],
        skillsDir: loaded?.skillsDir,
        instructionsCount: loaded?.instructions?.length ?? 0,
      };
      print(info, () => {
        console.log(
          `Plugin: ${info.name}${info.version ? `@${info.version}` : ''}`,
        );
        console.log(`  Status     : ${info.enabled ? 'enabled' : 'disabled'}`);
        if (info.managed) console.log(`  Managed    : ${info.managed}`);
        console.log(`  Source     : ${info.source}`);
        if (info.installDir) console.log(`  InstallDir : ${info.installDir}`);
        if (info.sha256) console.log(`  SHA-256    : ${info.sha256}`);
        if (info.description) console.log(`  Description: ${info.description}`);
        if (info.requires.length)
          console.log(`  Requires   : ${info.requires.join(', ')}`);
        if (info.skillsDir) console.log(`  SkillsDir  : ${info.skillsDir}`);
      });
    },

    init: async () => {
      if (!target) {
        throw new Error(
          'Specify target directory: `exoproc plugin init <dir> [--name <id>] [--requires <a,b>]`.',
        );
      }
      const reqRaw = strFlag(values.requires);
      const res = scaffoldPlugin({
        targetDir: target,
        name: strFlag(values.name) || inferPluginName(target),
        description: strFlag(values.description),
        requires: reqRaw
          ? reqRaw
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : [],
        includeSkill: !values['no-skill'],
      });
      print(res, () => {
        console.log(`Scaffolded Exoproc plugin "${res.name}" in ${res.dir}`);
        for (const f of res.files) console.log(`  + ${f}`);
        console.log(
          `\nNext:\n  cd ${target}\n  exoproc plugin add .\n  exoproc plugin doctor`,
        );
      });
    },

    install: async () => {
      if (!target) {
        throw new Error(
          'Specify a plugin source (`gh:owner/repo/subdir`, tarball URL, local path, or catalog alias).',
        );
      }
      const dryRun = Boolean(values['dry-run']);
      const result = await installPlugin(target, {
        scope: isProject ? 'project' : 'global',
        name: strFlag(values.name),
        sha256: strFlag(values.sha256),
        installDeps: !values['no-deps'],
        force: Boolean(values.force),
        dryRun,
        silent: !values.verbose,
        onProgress: isJson ? undefined : (m) => console.log(`  ${m}`),
      });
      print(result, () => {
        for (const item of result.installed) {
          const via = item.dependencyOf
            ? ` (required by ${item.dependencyOf})`
            : '';
          const ver = item.version ? `@${item.version}` : '';
          console.log(
            `${dryRun ? '[dry-run] ' : ''}Installed "${item.name}"${ver} [${item.kind}] -> ${item.source}${via}`,
          );
        }
        if (result.skipped.length) {
          console.log(`Already enabled: ${result.skipped.join(', ')}`);
        }
        if (!dryRun) {
          console.log(`Config: ${result.configPath}`);
          console.log(`Store : ${result.pluginsDir}`);
        }
      });
    },

    update: async () => {
      const result = await updatePlugins(target, {
        scope: isProject ? 'project' : 'global',
        silent: !values.verbose,
        onProgress: isJson ? undefined : (m) => console.log(`  ${m}`),
      });
      print(result, () => {
        for (const u of result.updated) {
          console.log(
            `Updated "${u.name}"${u.version ? `@${u.version}` : ''} (${u.source})`,
          );
        }
        for (const s of result.skipped) {
          console.log(`Skipped "${s.name}": ${s.reason}`);
        }
        if (!result.updated.length && !result.skipped.length) {
          console.log('No plugins configured to update.');
        }
      });
    },

    list: async () => {
      const entries = resolveConfiguredPlugins();
      const globalCfg = readPluginsConfig(getGlobalPluginsConfigPath());
      const projectCfg = readPluginsConfig(getProjectPluginsConfigPath());
      print(
        {
          globalConfigPath: getGlobalPluginsConfigPath(),
          globalPluginsDir: getGlobalPluginsDir(),
          projectConfigPath: getProjectPluginsConfigPath(),
          globalCount: globalCfg.plugins.length,
          projectCount: projectCfg.plugins.length,
          plugins: entries,
        },
        () => {
          if (entries.length === 0) {
            console.log(
              `No plugins configured.\nInstall plugins with:\n  exoproc plugin install <source>\n  exoproc plugin add /path/to/local/plugin\nConfig: ${getGlobalPluginsConfigPath()}\nStore : ${getGlobalPluginsDir()}`,
            );
            return;
          }
          for (const e of entries) {
            const flag = e.enabled ? 'enabled ' : 'disabled';
            const kind = e.managed ? `[${e.managed}] ` : '';
            const ver = e.version ? `@${e.version}` : '';
            console.log(
              `  [${flag}] ${(e.name + ver).padEnd(20)} ${kind}${e.source}`,
            );
          }
        },
      );
    },

    add: async () => {
      if (!target) throw new Error('Specify a local plugin directory path.');
      const resolvedPath = resolve(target);
      const storedSource =
        target.startsWith('./') ||
        target.startsWith('../') ||
        existsSync(resolvedPath)
          ? resolvedPath
          : target;
      const loaded = await loadPluginFromSource(storedSource).catch(() => null);
      const name =
        strFlag(values.name) || loaded?.name || inferPluginName(storedSource);
      upsertPluginEntry(configPath, {
        name,
        source: storedSource,
        enabled: true,
        managed: 'local',
        ...(loaded?.version ? { version: loaded.version } : {}),
      });
      print(
        { ok: true, name, source: storedSource, configPath, loaded: !!loaded },
        () =>
          console.log(
            `Added plugin "${name}" -> ${storedSource}${loaded ? ` (v${loaded.version})` : ' (deferred validation)'}`,
          ),
      );
    },

    uninstall: async () => {
      if (!target) throw new Error('Specify plugin name to remove.');
      const res = await uninstallPlugin(target, {
        scope: isProject ? 'project' : 'global',
      });
      if (!res.removed) {
        throw new Error(`Plugin "${target}" not found in ${res.configPath}.`);
      }
      print(
        {
          ok: true,
          removed: target,
          cleaned: res.cleaned,
          configPath: res.configPath,
        },
        () =>
          console.log(
            `Removed plugin "${target}"${res.cleaned ? ' and cleaned up installed files' : ''} from ${res.configPath}.`,
          ),
      );
    },

    enable: async () => {
      if (!target) throw new Error(`Specify plugin name to ${sub}.`);
      const enabled = sub === 'enable';
      const { updated } = setPluginEnabled(configPath, target, enabled);
      if (!updated) {
        throw new Error(`Plugin "${target}" not found in ${configPath}.`);
      }
      print({ ok: true, name: target, enabled, configPath }, () =>
        console.log(`${enabled ? 'Enabled' : 'Disabled'} plugin "${target}".`),
      );
    },

    doctor: async () => {
      const entries = resolveConfiguredPlugins();
      const reports: PluginDoctorReport[] = [];
      const loadedPlugins: ExoprocPlugin[] = [];
      const disabledNames = new Set<string>();
      for (const entry of entries) {
        if (!entry.enabled) {
          disabledNames.add(entry.name);
          reports.push({
            name: entry.name,
            source: entry.source,
            enabled: false,
            status: 'disabled',
          });
          continue;
        }
        try {
          const plugin = await loadPluginFromSource(entry.source, {
            ...(entry.installDir ? { installDir: entry.installDir } : {}),
          });
          loadedPlugins.push(plugin);
          reports.push({
            name: plugin.name,
            source: entry.source,
            enabled: true,
            status: 'ok',
            version: plugin.version,
            ...(plugin.requires?.length ? { requires: plugin.requires } : {}),
          });
        } catch (err) {
          reports.push({
            name: entry.name,
            source: entry.source,
            enabled: true,
            status: 'error',
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      let orderError: string | undefined;
      let loadOrder: string[] = [];
      try {
        loadOrder = resolvePluginOrder(loadedPlugins, disabledNames).map(
          (p) => p.name,
        );
      } catch (err) {
        orderError = err instanceof Error ? err.message : String(err);
      }
      const ok = !orderError && reports.every((r) => r.status !== 'error');
      print({ ok, loadOrder, orderError, plugins: reports }, () => {
        console.log(`Plugin Doctor: ${ok ? 'OK' : 'ISSUES FOUND'}`);
        if (loadOrder.length) {
          console.log(`  Load order: ${loadOrder.join(' -> ')}`);
        }
        if (orderError) console.error(`  Dependency error: ${orderError}`);
        for (const r of reports) {
          const extra = r.error
            ? ` (${r.error})`
            : r.requires?.length
              ? ` requires=[${r.requires.join(', ')}]`
              : '';
          console.log(
            `  [${r.status}] ${r.name}${r.version ? `@${r.version}` : ''}${extra}`,
          );
        }
      });
      if (!ok) process.exit(1);
    },
  };

  handlers.search = handlers.catalog!;
  handlers.i = handlers.install!;
  handlers.up = handlers.update!;
  handlers.remove = handlers.uninstall!;
  handlers.rm = handlers.uninstall!;
  handlers.disable = handlers.enable!;

  const handler = handlers[sub];
  if (!handler) {
    throw new Error(
      `Unknown plugin subcommand "${sub}". Run "exoproc plugin --help".`,
    );
  }
  await handler();
}
