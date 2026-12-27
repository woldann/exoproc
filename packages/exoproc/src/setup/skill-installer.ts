import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BUNDLED_SKILL_NAMES = ['exoproc'] as const;

export type BundledSkillName = (typeof BUNDLED_SKILL_NAMES)[number];

export const DEFAULT_SKILL_CONTENT = `---
name: exoproc
description: >-
  Native Windows x64 reverse engineering (nthread, minhook, memory manipulation, TinyCC JIT, desktop inspection) and dynamic plugin host via the Exoproc MCP Server.
---

# Exoproc MCP Server Guide

Exoproc is a single-binary Bun AOT MCP host exposing **21 core native Windows x64 reverse engineering tools**, plus additional tools and skills registered dynamically by installed plugins (\`exoproc plugin\`).

> **Important Rule for AI Agents:** When asked to interact with a live Windows process (or a domain exposed by an installed plugin), **use the Exoproc MCP tools directly**. Do not browse the Exoproc repository unless asked to modify Exoproc itself.

## Core Native Windows x64 RE Workflow (21 Tools)
1. \`list_processes\` / \`list_windows\` — find target PID.
2. \`open_accessor({ pid })\` — open the single active session.
3. Use \`execute_code\`, \`execute_local_code\`, \`read_memory\`, \`write_memory\`, \`scan_pattern\`, \`allocate_memory\`, \`hook_install\`, \`hook_remove\`, \`hook_events\`, \`list_hooks\`, \`call\`, \`compile_c\`, \`compile_shellcode\`, \`disassemble\`, \`take_screenshot\`.
4. Clean exit: \`close_accessor({})\`.

## Plugins
Run \`exoproc plugin install <source>\` to install a plugin from a GitHub spec, tarball URL, or local directory, and \`exoproc setup --skill-only\` to sync plugin skills to your AI agent.
`;

export interface DiscoveredSkill {
  name: string;
  content: string;
  sourcePath: string;
}

/**
 * Scans plugin `skillsDir` folders for `<skillName>/SKILL.md` files so
 * `exoproc setup` installs both the core `exoproc` skill and every active
 * plugin's skills into Antigravity, Claude Code, Cursor, Windsurf, etc.
 */
export function discoverPluginSkills(skillDirs: string[]): DiscoveredSkill[] {
  const seen = new Set<string>();
  const skills: DiscoveredSkill[] = [];
  for (const dir of skillDirs) {
    if (!dir || !existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const skillFile = join(dir, entry.name, 'SKILL.md');
      if (!existsSync(skillFile) || seen.has(entry.name)) continue;
      const content = readFileSync(skillFile, 'utf8');
      seen.add(entry.name);
      skills.push({ name: entry.name, content, sourcePath: skillFile });
    }
  }
  return skills;
}

export function getSkillContent(skillName = 'exoproc'): string | null {
  const safeName = skillName.trim() || 'exoproc';
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(process.cwd(), '.agents', 'skills', safeName, 'SKILL.md'),
    join(process.cwd(), '..', '..', '.agents', 'skills', safeName, 'SKILL.md'),
    join(
      here,
      '..',
      '..',
      '..',
      '..',
      '.agents',
      'skills',
      safeName,
      'SKILL.md',
    ),
  ];
  for (const c of candidates) {
    if (existsSync(c)) {
      return readFileSync(c, 'utf8');
    }
  }
  return safeName === 'exoproc' ? DEFAULT_SKILL_CONTENT : null;
}

function inferSkillNameFromPath(targetPath: string): string {
  const base = basename(targetPath).toLowerCase();
  if (base === 'skill.md') {
    return basename(dirname(targetPath));
  }
  const stem = base.replace(/\.(md|mdc)$/i, '');
  return stem || 'exoproc';
}

export function installSkills(
  paths: string[],
  dryRun = false,
  extraPluginSkills: DiscoveredSkill[] = [],
): string[] {
  const cache = new Map<string, string | null>();
  const installed: string[] = [];
  const writtenTargets = new Set<string>();

  const writeSkill = (targetPath: string, content: string) => {
    if (writtenTargets.has(targetPath)) return;
    writtenTargets.add(targetPath);
    try {
      if (!dryRun) {
        const dir = dirname(targetPath);
        if (!existsSync(dir)) {
          mkdirSync(dir, { recursive: true });
        }
        writeFileSync(targetPath, content, 'utf8');
      }
      installed.push(targetPath);
    } catch (err) {
      console.error(`Failed to install skill to ${targetPath}:`, err);
    }
  };

  for (const targetPath of paths) {
    const skillName = inferSkillNameFromPath(targetPath);
    if (!cache.has(skillName)) {
      cache.set(skillName, getSkillContent(skillName));
    }
    const content = cache.get(skillName);
    if (content) writeSkill(targetPath, content);

    // For `<skillsRoot>/<skillName>/SKILL.md` layouts (Antigravity, Claude Code,
    // Codex, etc.), place each active plugin's `<pluginSkill>/SKILL.md` right beside it.
    if (
      extraPluginSkills.length > 0 &&
      basename(targetPath).toLowerCase() === 'skill.md'
    ) {
      const skillsRoot = dirname(dirname(targetPath));
      for (const ps of extraPluginSkills) {
        writeSkill(join(skillsRoot, ps.name, 'SKILL.md'), ps.content);
      }
    }
  }
  return installed;
}
