import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import type { ClientDefinition } from './types.js';

export interface WriteConfigResult {
  path: string;
  status: 'configured' | 'already_current' | 'failed';
  error?: string;
  backupPath?: string;
}

/**
 * Strips `//` and `/* ... *\/` comments and trailing commas without touching
 * content inside JSON string literals (e.g. URLs or Windows paths).
 */
function parseJsonc(content: string): any {
  if (!content || !content.trim()) return {};
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < content.length; i++) {
    const ch = content[i]!;
    const next = content[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < content.length && content[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (
        i < content.length &&
        !(content[i] === '*' && content[i + 1] === '/')
      ) {
        i++;
      }
      i++;
      continue;
    }
    out += ch;
  }
  const cleaned = out.replace(/,\s*([}\]])/g, '$1').trim();
  return cleaned ? JSON.parse(cleaned) : {};
}

function matchesCommand(
  doc: any,
  client: ClientDefinition,
  command: string[],
): boolean {
  const args = command.slice(1).join(' ');
  if (client.format === 'zed') {
    const entry = doc?.context_servers?.exoproc;
    return (
      entry?.command?.path === command[0] &&
      Array.isArray(entry?.command?.args) &&
      entry.command.args.join(' ') === args
    );
  }
  const entry = doc?.mcpServers?.exoproc;
  return (
    entry?.command === command[0] &&
    Array.isArray(entry?.args) &&
    entry.args.join(' ') === args
  );
}

export function isClientConfigured(
  client: ClientDefinition,
  configPath: string,
  command: string[],
): boolean {
  if (!existsSync(configPath)) return false;
  try {
    const raw = readFileSync(configPath, 'utf8');
    if (!raw.trim()) return false;
    return matchesCommand(parseJsonc(raw), client, command);
  } catch {
    return false;
  }
}

export function updateClientConfig(
  client: ClientDefinition,
  configPath: string,
  command: string[],
  dryRun = false,
): WriteConfigResult {
  try {
    let doc: any = {};
    const existed = existsSync(configPath);
    if (existed) {
      const content = readFileSync(configPath, 'utf8');
      if (content.trim()) {
        try {
          doc = parseJsonc(content);
        } catch (err: any) {
          return {
            path: configPath,
            status: 'failed',
            error: `Existing config at ${configPath} is not valid JSON/JSONC: ${err.message}`,
          };
        }
      }
    }

    if (existed && matchesCommand(doc, client, command)) {
      return { path: configPath, status: 'already_current' };
    }
    if (dryRun) {
      return { path: configPath, status: 'configured' };
    }

    const dir = dirname(configPath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }

    let backupPath: string | undefined;
    if (existed) {
      backupPath = `${configPath}.exoproc.bak`;
      copyFileSync(configPath, backupPath);
    }

    if (client.format === 'zed') {
      doc.context_servers = doc.context_servers || {};
      doc.context_servers.exoproc = {
        command: { path: command[0], args: command.slice(1) },
      };
    } else {
      doc.mcpServers = doc.mcpServers || {};
      doc.mcpServers.exoproc = {
        command: command[0],
        args: command.slice(1),
      };
    }

    writeFileSync(configPath, JSON.stringify(doc, null, 2) + '\n', 'utf8');
    return { path: configPath, status: 'configured', backupPath };
  } catch (err: any) {
    return {
      path: configPath,
      status: 'failed',
      error: err?.message || String(err),
    };
  }
}
