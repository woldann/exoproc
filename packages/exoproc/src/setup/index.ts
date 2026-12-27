import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { SUPPORTED_CLIENTS } from './clients.js';
import { updateClientConfig, isClientConfigured } from './config-writer.js';
import {
  loadConfiguredPlugins,
  resolveConfiguredPlugins,
  resolvePluginPackageDir,
} from 'exoproc-plugin-sdk';
import {
  discoverPluginSkills,
  installSkills,
  type DiscoveredSkill,
} from './skill-installer.js';
import type {
  ClientConfigStatus,
  SetupContext,
  SetupOptions,
  SetupSummary,
} from './types.js';

export * from './types.js';
export * from './clients.js';
export * from './config-writer.js';
export * from './skill-installer.js';

/**
 * Returns true when running as a standalone compiled AOT executable
 * (`exoproc.exe` / `exoproc`) rather than from source via `bun`.
 */
export function isAotBinary(): boolean {
  if (
    typeof (globalThis as { EXOPROC_AOT?: unknown }).EXOPROC_AOT !== 'undefined'
  ) {
    return Boolean((globalThis as { EXOPROC_AOT?: unknown }).EXOPROC_AOT);
  }
  const execBase = process.execPath
    ? basename(process.execPath).toLowerCase()
    : '';
  return (
    execBase.startsWith('exoproc') &&
    !execBase.endsWith('.js') &&
    !execBase.endsWith('.mjs') &&
    !execBase.endsWith('.ts')
  );
}

function resolveBunCommand(
  home: string,
  platform: NodeJS.Platform,
): string | null {
  if (
    process.execPath &&
    basename(process.execPath).toLowerCase().startsWith('bun')
  ) {
    return process.execPath;
  }

  const defaultBun = join(
    home,
    '.bun',
    'bin',
    platform === 'win32' ? 'bun.exe' : 'bun',
  );
  if (existsSync(defaultBun)) {
    return defaultBun;
  }

  const check = spawnSync('bun', ['--version'], {
    stdio: 'ignore',
    timeout: 3000,
  });
  return check.status === 0 ? 'bun' : null;
}

export function createSetupContext(options?: {
  command?: string[];
  home?: string;
  dev?: boolean;
}): SetupContext {
  const home = options?.home || homedir();
  const platform = process.platform;
  const env = process.env;
  const cwd = process.cwd();

  // Determine runner command:
  // 1. Dev mode: run local dist cli.js with Bun.
  // 2. Standalone AOT binary (`exoproc.exe` / `exoproc`): point directly to `[process.execPath, 'mcp']`.
  // 3. Running from source via Bun: point to `[bunCmd, cliPath, 'mcp']`.
  let command = options?.command;
  if (!command || command.length === 0) {
    const bunCmd = resolveBunCommand(home, platform);
    if (options?.dev) {
      const localDist = join(cwd, 'packages', 'exoproc', 'dist', 'cli.js');
      command = [bunCmd ?? 'bun', localDist, 'mcp'];
    } else if (isAotBinary()) {
      command = [process.execPath, 'mcp'];
    } else {
      const localDist = join(cwd, 'packages', 'exoproc', 'dist', 'cli.js');
      command = [bunCmd ?? 'bun', localDist, 'mcp'];
    }
  }

  return {
    home,
    platform,
    env,
    cwd,
    command,
  };
}

export function detectClients(ctx: SetupContext): ClientConfigStatus[] {
  const results: ClientConfigStatus[] = [];

  for (const client of SUPPORTED_CLIENTS) {
    const detected = client.detect(ctx);
    const configPaths = client.getConfigPaths(ctx);
    const primaryConfig = configPaths[0] ?? '';
    const alreadyConfigured = isClientConfigured(
      client,
      primaryConfig,
      ctx.command,
    );
    const skillPaths = client.getSkillPaths ? client.getSkillPaths(ctx) : [];

    results.push({
      client,
      detected,
      configPath: primaryConfig,
      alreadyConfigured,
      skillPaths,
    });
  }

  return results;
}

async function collectConfiguredPluginSkills(
  cwd: string,
): Promise<DiscoveredSkill[]> {
  const entries = resolveConfiguredPlugins({ cwd });
  if (entries.length === 0) return [];
  const skillDirs: string[] = [];
  const loaded = await loadConfiguredPlugins(entries, { cwd }).catch(
    () => null,
  );
  if (loaded) {
    for (const plugin of loaded.plugins) {
      if (plugin.skillsDir && existsSync(plugin.skillsDir)) {
        skillDirs.push(plugin.skillsDir);
      }
    }
  }
  // Also auto-discover conventional `<pluginDir>/skills` folders even when a
  // plugin doesn't explicitly export `skillsDir`.
  for (const entry of entries) {
    if (!entry.enabled) continue;
    const pkgDir =
      entry.installDir ?? resolvePluginPackageDir(entry.source, { cwd });
    if (pkgDir) {
      const conventional = join(pkgDir, 'skills');
      if (existsSync(conventional) && !skillDirs.includes(conventional)) {
        skillDirs.push(conventional);
      }
    }
  }
  return discoverPluginSkills(skillDirs);
}

export async function runSetup(
  options: SetupOptions = {},
): Promise<SetupSummary> {
  const ctx = createSetupContext({
    command: options.command,
    home: options.home,
    dev: options.dev,
  });
  const pluginSkills = await collectConfiguredPluginSkills(ctx.cwd);
  const statuses = detectClients(ctx);

  const targetStatuses = statuses.filter((st) => {
    if (options.clients && options.clients.length > 0) {
      return options.clients.includes(st.client.id);
    }
    return st.detected;
  });

  const summary: SetupSummary = {
    configured: [],
    alreadyCurrent: [],
    failed: [],
    skillsInstalled: [],
    dryRun: !!options.dryRun,
  };

  for (const st of targetStatuses) {
    if (options.skillOnly) {
      if (st.skillPaths.length > 0) {
        const installed = installSkills(
          st.skillPaths,
          options.dryRun,
          pluginSkills,
        );
        summary.skillsInstalled.push(...installed);
      }
      continue;
    }

    const configPaths = st.client.getConfigPaths(ctx);
    for (const cfgPath of configPaths) {
      const res = updateClientConfig(
        st.client,
        cfgPath,
        ctx.command,
        options.dryRun,
      );
      if (res.status === 'configured') {
        summary.configured.push(`${st.client.displayName} (${cfgPath})`);
      } else if (res.status === 'already_current') {
        summary.alreadyCurrent.push(`${st.client.displayName} (${cfgPath})`);
      } else if (res.status === 'failed') {
        summary.failed.push({
          client: st.client.displayName,
          error: res.error || 'Unknown error',
        });
      }
    }

    if (st.skillPaths.length > 0) {
      const installed = installSkills(
        st.skillPaths,
        options.dryRun,
        pluginSkills,
      );
      summary.skillsInstalled.push(...installed);
    }
  }

  return summary;
}
