import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export interface ScaffoldPluginOptions {
  targetDir: string;
  name: string;
  description?: string;
  requires?: string[];
  includeSkill?: boolean;
}

export interface ScaffoldPluginResult {
  dir: string;
  name: string;
  files: string[];
}

function toPascalCase(id: string): string {
  return id
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join('');
}

/**
 * Scaffolds a ready-to-bundle Exoproc plugin directory (source, `skills/`,
 * `package.json`, `scripts/build.ts`, and `README.md`) so developers can go
 * from zero to `exoproc plugin add <dir>` in seconds.
 */
export function scaffoldPlugin(
  options: ScaffoldPluginOptions,
): ScaffoldPluginResult {
  const dir = resolve(options.targetDir);
  const name = options.name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!name) {
    throw new Error('Plugin name must contain letters or digits.');
  }
  const requires = (options.requires ?? [])
    .map((r) => r.trim())
    .filter(Boolean);
  const description =
    options.description?.trim() || `Custom Exoproc plugin: ${name}`;
  const pascal = toPascalCase(name);
  const includeSkill = options.includeSkill ?? true;

  const pkgPath = join(dir, 'package.json');
  if (existsSync(pkgPath)) {
    throw new Error(
      `Target directory "${dir}" already contains a package.json.`,
    );
  }

  mkdirSync(join(dir, 'src'), { recursive: true });
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  if (includeSkill) {
    mkdirSync(join(dir, 'skills', name), { recursive: true });
  }

  const files: string[] = [];
  const write = (relPath: string, content: string) => {
    const abs = join(dir, relPath);
    writeFileSync(abs, content, 'utf8');
    files.push(abs);
  };

  write(
    'package.json',
    `${JSON.stringify(
      {
        name: `exoproc-plugin-${name}`,
        version: '0.1.0',
        description,
        type: 'module',
        main: './dist/index.js',
        exports: {
          '.': {
            types: './dist/index.d.ts',
            import: './dist/index.js',
          },
        },
        engines: {
          bun: '>=1.5.0',
        },
        scripts: {
          build: 'bun run scripts/build.ts',
        },
        dependencies: {
          zod: '^3.24.1',
        },
        devDependencies: {
          'exoproc-plugin-sdk': '^0.1.0',
        },
        ...(requires.length
          ? {
              exoproc: {
                dependencies: Object.fromEntries(
                  requires.map((r) => [
                    r,
                    `gh:woldann/exoproc-${r}/packages/plugin`,
                  ]),
                ),
              },
            }
          : {}),
      },
      null,
      2,
    )}\n`,
  );

  write(
    'src/index.ts',
    `import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { defineExoprocPlugin, type ExoprocPlugin } from 'exoproc-plugin-sdk';

export interface ${pascal}PluginApi {
  ping: () => string;
}

export function create${pascal}Plugin(): ExoprocPlugin<${pascal}PluginApi> {
  return defineExoprocPlugin<${pascal}PluginApi>({
    name: ${JSON.stringify(name)},
    version: '0.1.0',
    description: ${JSON.stringify(description)},
${requires.length ? `    requires: ${JSON.stringify(requires)},\n` : ''}${includeSkill ? `    skillsDir: resolve(join(dirname(fileURLToPath(import.meta.url)), '../skills')),\n` : ''}    setup() {
      return { ping: () => '${name}:ok' };
    },
    registerMcp(mcp) {
      mcp.register(
        '${name.replace(/-/g, '_')}_ping',
        'Health check tool exposed by the ${name} plugin.',
        {
          echo: z.string().optional().describe('Optional text to echo back'),
        },
        ({ echo }) => ({ ok: true, plugin: '${name}', echo: echo ?? 'pong' }),
      );
    },
    registerCli(cli) {
      cli.registerCommand({
        name: '${name}',
        summary: '${description}',
        run(argv) {
          console.log('[${name}]', argv.join(' ') || 'ready');
        },
      });
    },
  });
}

export default create${pascal}Plugin;
`,
  );

  write(
    'scripts/build.ts',
    `import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const OUT = join(ROOT, 'dist');
mkdirSync(OUT, { recursive: true });

const res = await Bun.build({
  entrypoints: [join(ROOT, 'src', 'index.ts')],
  outdir: OUT,
  target: 'bun',
  format: 'esm',
  sourcemap: 'none',
  external: ['bun:ffi'],
});

if (!res.success) {
  for (const log of res.logs) console.error(log);
  process.exit(1);
}
console.log('Built', res.outputs.map((o) => o.path).join(', '));
`,
  );

  if (includeSkill) {
    write(
      `skills/${name}/SKILL.md`,
      `---
name: ${name}
description: ${description}
---

# ${pascal} Exoproc Plugin

Use \`${name.replace(/-/g, '_')}_ping\` to verify this plugin is loaded.
`,
    );
  }

  write(
    'README.md',
    `# exoproc-plugin-${name}

${description}

## Development

\`\`\`bash
bun install
bun run build
exoproc plugin add .
exoproc plugin doctor
exoproc setup --skill-only
\`\`\`
`,
  );

  return { dir, name, files };
}
