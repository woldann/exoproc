import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PluginHost,
  classifyPluginSource,
  defineExoprocPlugin,
  downloadAndExtractTarball,
  extractPackageName,
  fetchPluginCatalog,
  inferPluginName,
  installPlugin,
  loadConfiguredPlugins,
  loadPluginFromSource,
  readPluginsConfig,
  registerHostModules,
  removePluginEntry,
  resolveConfiguredPlugins,
  resolvePluginOrder,
  resolvePluginSpec,
  scaffoldPlugin,
  setPluginEnabled,
  uninstallPlugin,
  updatePlugins,
  upsertPluginEntry,
} from 'exoproc-plugin-sdk';
import { discoverPluginSkills, installSkills, mcp } from 'exoproc';

describe('exoproc-plugin-sdk', () => {
  test('resolves topological dependency order (minecraft -> java)', () => {
    const java = defineExoprocPlugin({ name: 'java', version: '1.0.0' });
    const mc = defineExoprocPlugin({
      name: 'minecraft',
      version: '1.0.0',
      requires: ['java'],
    });
    const ordered = resolvePluginOrder([mc, java]);
    expect(ordered.map((p) => p.name)).toEqual(['java', 'minecraft']);
  });

  test('detects circular, missing, disabled, and duplicate dependencies', () => {
    const a = defineExoprocPlugin({
      name: 'a',
      version: '1.0.0',
      requires: ['b'],
    });
    const b = defineExoprocPlugin({
      name: 'b',
      version: '1.0.0',
      requires: ['a'],
    });
    expect(() => resolvePluginOrder([a, b])).toThrow(/Circular/);

    const orphan = defineExoprocPlugin({
      name: 'mc',
      version: '1.0.0',
      requires: ['java'],
    });
    expect(() => resolvePluginOrder([orphan])).toThrow(/missing plugin "java"/);
    expect(() => resolvePluginOrder([orphan], new Set(['java']))).toThrow(
      /disabled plugin "java"/,
    );

    expect(() =>
      resolvePluginOrder([
        defineExoprocPlugin({ name: 'dup', version: '1.0.0' }),
        defineExoprocPlugin({ name: 'dup', version: '2.0.0' }),
      ]),
    ).toThrow(/Duplicate/);
  });

  test('shares typed service APIs across dependent plugins and disposes in reverse order', async () => {
    const log: string[] = [];
    const java = defineExoprocPlugin<{ tag: () => string }>({
      name: 'java',
      version: '0.1.0',
      setup(ctx) {
        log.push('setup:java');
        ctx.onDispose(() => {
          log.push('cleanup:java');
        });
        return { tag: () => 'jvm-ready' };
      },
      dispose() {
        log.push('dispose:java');
      },
    });
    const mc = defineExoprocPlugin<{ status: string }>({
      name: 'minecraft',
      version: '0.1.0',
      requires: ['java'],
      setup(ctx) {
        const j = ctx.requirePlugin<{ tag: () => string }>('java');
        log.push(`setup:minecraft:${j.tag()}`);
        ctx.onDispose(() => {
          log.push('cleanup:minecraft');
        });
        return { status: j.tag() };
      },
      dispose() {
        log.push('dispose:minecraft');
      },
    });

    const host = new PluginHost();
    await host.initialize([mc, java]);
    expect(host.getContext().listPlugins()).toEqual(['java', 'minecraft']);
    expect(
      host.getContext().requirePlugin<{ status: string }>('minecraft').status,
    ).toBe('jvm-ready');

    await host.dispose();
    expect(log).toEqual([
      'setup:java',
      'setup:minecraft:jvm-ready',
      'cleanup:minecraft',
      'cleanup:java',
      'dispose:minecraft',
      'dispose:java',
    ]);
  });

  test('manages global + project plugin configs with local override', () => {
    const dir = mkdtempSync(join(tmpdir(), 'exoproc-plug-cfg-'));
    try {
      const globalPath = join(dir, 'global', 'plugins.json');
      const projectPath = join(dir, 'proj', '.exoproc', 'plugins.json');

      upsertPluginEntry(globalPath, {
        name: 'java',
        source: 'gh:woldann/exoproc-java/packages/plugin',
        enabled: true,
      });
      upsertPluginEntry(globalPath, {
        name: 'minecraft',
        source: '../exoproc-minecraft',
        enabled: true,
      });
      upsertPluginEntry(projectPath, {
        name: 'minecraft',
        source: './local-mc',
        enabled: false,
      });

      const merged = resolveConfiguredPlugins({ globalPath, projectPath });
      expect(merged.length).toBe(2);
      const mc = merged.find((p) => p.name === 'minecraft')!;
      expect(mc.enabled).toBe(false);
      expect(mc.source).toBe(join(dir, 'proj', '.exoproc', 'local-mc'));

      setPluginEnabled(projectPath, 'minecraft', true);
      expect(
        resolveConfiguredPlugins({ globalPath, projectPath }).find(
          (p) => p.name === 'minecraft',
        )!.enabled,
      ).toBe(true);

      removePluginEntry(globalPath, 'java');
      expect(
        resolveConfiguredPlugins({ globalPath, projectPath }).map(
          (p) => p.name,
        ),
      ).toEqual(['minecraft']);

      expect(inferPluginName('exoproc-plugin-minecraft')).toBe('minecraft');
      expect(inferPluginName('../exoproc-java')).toBe('java');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('dynamically loads a local plugin file from disk', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'exoproc-dyn-plug-'));
    try {
      const file = join(dir, 'sample-plugin.mjs');
      writeFileSync(
        file,
        `export default { name: 'sample', version: '0.2.0', api: { ok: true } };`,
      );
      const plugin = await loadPluginFromSource(file);
      expect(plugin.name).toBe('sample');
      expect(plugin.version).toBe('0.2.0');
      expect((plugin.api as { ok: boolean }).ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('exoproc-mcp core loads only 21 native tools by default and mounts dependent plugins dynamically', () => {
    const coreOnly = mcp.createMcpServer() as any;
    const coreTools = Object.keys(coreOnly._registeredTools ?? {});
    expect(coreTools.length).toBe(21);
    expect(coreTools.includes('list_processes')).toBe(true);
    expect(coreTools.includes('mc_find')).toBe(false);
    expect(coreTools.includes('jvm_inspect_jar')).toBe(false);

    const mockJava = defineExoprocPlugin({
      name: 'java',
      version: '0.1.0',
      api: { ready: true },
      registerMcp(mcp) {
        mcp.register('jvm_mock', 'Mock JVM tool', {}, () => ({ ok: true }));
      },
    });
    const mockMc = defineExoprocPlugin({
      name: 'minecraft',
      version: '0.1.0',
      requires: ['java'],
      setup(ctx) {
        const j = ctx.requirePlugin<{ ready: boolean }>('java');
        if (!j.ready) throw new Error('java not ready');
      },
      registerMcp(mcp) {
        mcp.register('mc_mock', 'Mock MC tool', {}, () => ({ ok: true }));
      },
    });
    const withPlugins = mcp.createMcpServer({
      plugins: [mockMc, mockJava],
    }) as any;
    const loadedTools = Object.keys(withPlugins._registeredTools ?? {});
    expect(loadedTools.length).toBe(23);
    expect(loadedTools.includes('jvm_mock')).toBe(true);
    expect(loadedTools.includes('mc_mock')).toBe(true);
  });

  test('classifies git/tarball/local sources and rejects bare npm names', () => {
    expect(
      classifyPluginSource('gh:woldann/exoproc-minecraft/packages/plugin'),
    ).toBe('git');
    expect(classifyPluginSource('github:woldann/exoproc-java#main')).toBe(
      'git',
    );
    expect(classifyPluginSource('https://example.com/plugin.tar.gz')).toBe(
      'tarball',
    );
    expect(classifyPluginSource('/tmp/my-plugin')).toBe('local');
    expect(classifyPluginSource('./local-plugin')).toBe('local');
    expect(() => classifyPluginSource('some-npm-pkg')).toThrow(/Unsupported/);

    expect(extractPackageName('@scope/pkg@1.2.3')).toBe('@scope/pkg');
    expect(extractPackageName('exoproc-plugin-minecraft@latest')).toBe(
      'exoproc-plugin-minecraft',
    );

    const mockCatalog = [
      {
        name: 'minecraft',
        source: 'gh:woldann/exoproc-minecraft/packages/plugin',
        description: 'Mock plugin entry',
      },
    ];
    expect(resolvePluginSpec('minecraft', mockCatalog).spec).toBe(
      'gh:woldann/exoproc-minecraft/packages/plugin',
    );
    expect(resolvePluginSpec('minecraft#v0.2.0', mockCatalog).spec).toBe(
      'gh:woldann/exoproc-minecraft/packages/plugin#v0.2.0',
    );
    expect(resolvePluginSpec('gh:acme/custom', mockCatalog).spec).toBe(
      'gh:acme/custom',
    );
  });

  test('installs git plugin with automatic requires resolution, updates, and uninstalls cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'exoproc-git-install-'));
    try {
      const configPath = join(dir, 'config', 'plugins.json');
      const pluginsDir = join(dir, 'store', 'plugins');
      const calls: string[] = [];

      const writeMockPlugin = (
        targetDir: string,
        name: string,
        version: string,
        extra = '',
      ) => {
        mkdirSync(targetDir, { recursive: true });
        writeFileSync(
          join(targetDir, 'package.json'),
          JSON.stringify({
            name: `exoproc-plugin-${name}`,
            version,
            type: 'module',
            main: './index.js',
          }),
        );
        writeFileSync(
          join(targetDir, 'index.js'),
          `export default { name: ${JSON.stringify(name)}, version: ${JSON.stringify(version)}${extra} };`,
        );
      };

      const testCatalog = [
        {
          name: 'java',
          source: 'gh:woldann/exoproc-java/packages/plugin',
          description: 'Mock Java plugin',
        },
        {
          name: 'minecraft',
          source: 'gh:woldann/exoproc-minecraft/packages/plugin',
          description: 'Mock Minecraft plugin',
          requires: ['java'],
        },
      ];

      // Dry-run resolves minecraft -> java without writing config
      const dry = await installPlugin('minecraft', {
        configPath,
        pluginsDir,
        catalog: testCatalog,
        dryRun: true,
      });
      expect(dry.dryRun).toBe(true);
      expect(dry.installed.map((i) => i.name)).toEqual(['minecraft', 'java']);
      expect(existsSync(configPath)).toBe(false);

      // Real install (offline adapter simulating giget)
      const res = await installPlugin('minecraft', {
        configPath,
        pluginsDir,
        catalog: testCatalog,
        adapters: {
          downloadGit: async (spec, opts) => {
            calls.push(spec);
            if (spec.includes('exoproc-minecraft')) {
              writeMockPlugin(
                opts.dir,
                'minecraft',
                '0.1.0',
                `, requires: ['java']`,
              );
            } else {
              writeMockPlugin(opts.dir, 'java', '0.1.0');
            }
            return { dir: opts.dir };
          },
        },
      });

      expect(res.installed.map((i) => i.name)).toEqual(['minecraft', 'java']);
      expect(calls).toEqual([
        'gh:woldann/exoproc-minecraft/packages/plugin',
        'gh:woldann/exoproc-java/packages/plugin',
      ]);

      // Runtime loader resolves plugins directly from installDir
      const cfg = readPluginsConfig(configPath);
      const loaded = await loadConfiguredPlugins(cfg.plugins, {
        searchDirs: [pluginsDir],
      });
      const ordered = resolvePluginOrder(loaded.plugins, loaded.disabledNames);
      expect(ordered.map((p) => p.name)).toEqual(['java', 'minecraft']);

      // Update refreshes version from manifest
      const upd = await updatePlugins('java', {
        configPath,
        pluginsDir,
        adapters: {
          downloadGit: async (_spec, opts) => {
            writeMockPlugin(opts.dir, 'java', '0.3.0');
            return { dir: opts.dir };
          },
        },
      });
      expect(upd.updated[0]?.version).toBe('0.3.0');
      expect(
        readPluginsConfig(configPath).plugins.find((p) => p.name === 'java')
          ?.version,
      ).toBe('0.3.0');

      // Uninstall removes config entry and deletes managed folder
      const mcDir = res.installed[0]?.installDir!;
      expect(existsSync(mcDir)).toBe(true);
      const un = await uninstallPlugin('minecraft', { configPath, pluginsDir });
      expect(un.removed).toBe(true);
      expect(un.cleaned).toBe(true);
      expect(existsSync(mcDir)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('verifies SHA-256 and extracts real tarball archives', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'exoproc-tar-plug-'));
    try {
      const src = join(dir, 'src', 'demo-1.0.0');
      mkdirSync(src, { recursive: true });
      writeFileSync(
        join(src, 'package.json'),
        JSON.stringify({ name: 'demo', version: '1.0.0', main: './index.js' }),
      );
      writeFileSync(
        join(src, 'index.js'),
        `export default { name: 'demo', version: '1.0.0' };`,
      );
      const archive = join(dir, 'demo.tar.gz');
      const tarProc = Bun.spawnSync([
        'tar',
        '-czf',
        archive,
        '-C',
        join(dir, 'src'),
        'demo-1.0.0',
      ]);
      expect(tarProc.exitCode).toBe(0);

      const tarBytes = readFileSync(archive);
      const validSha = createHash('sha256').update(tarBytes).digest('hex');
      const mockFetch = (async () =>
        new Response(tarBytes, { status: 200 })) as unknown as typeof fetch;

      await expect(
        downloadAndExtractTarball('https://example.com/demo.tar.gz', {
          dir: join(dir, 'bad'),
          sha256: '0'.repeat(64),
          fetchImpl: mockFetch,
        }),
      ).rejects.toThrow(/SHA-256 mismatch/);

      const extracted = await downloadAndExtractTarball(
        'https://example.com/demo.tar.gz',
        {
          dir: join(dir, 'ok'),
          sha256: validSha,
          fetchImpl: mockFetch,
        },
      );
      expect(extracted.sha256).toBe(validSha);
      expect(existsSync(join(dir, 'ok', 'index.js'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('discovers and installs plugin SKILL.md files alongside core skill', () => {
    const dir = mkdtempSync(join(tmpdir(), 'exoproc-plugin-skills-'));
    try {
      const pluginSkillsDir = join(dir, 'mc-plugin', 'skills');
      mkdirSync(join(pluginSkillsDir, 'minecraft-bot'), { recursive: true });
      writeFileSync(
        join(pluginSkillsDir, 'minecraft-bot', 'SKILL.md'),
        '# Minecraft Bot Skill\n',
      );
      const discovered = discoverPluginSkills([pluginSkillsDir]);
      expect(discovered.map((s) => s.name)).toEqual(['minecraft-bot']);

      const coreTarget = join(dir, 'agent', 'skills', 'exoproc', 'SKILL.md');
      const installed = installSkills([coreTarget], false, discovered);
      expect(installed).toEqual([
        coreTarget,
        join(dir, 'agent', 'skills', 'minecraft-bot', 'SKILL.md'),
      ]);
      expect(
        readFileSync(
          join(dir, 'agent', 'skills', 'minecraft-bot', 'SKILL.md'),
          'utf8',
        ),
      ).toContain('Minecraft Bot Skill');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('scaffolds a standalone plugin, merges remote catalog, and exposes host services', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'exoproc-scaffold-'));
    try {
      const scaffold = scaffoldPlugin({
        targetDir: join(dir, 'demo-ext'),
        name: 'demo-ext',
        requires: ['java'],
        description: 'Demo extension plugin',
      });
      expect(existsSync(join(scaffold.dir, 'package.json'))).toBe(true);
      expect(existsSync(join(scaffold.dir, 'src', 'index.ts'))).toBe(true);
      expect(
        existsSync(join(scaffold.dir, 'skills', 'demo-ext', 'SKILL.md')),
      ).toBe(true);

      const mockCatalogFetch = (async () =>
        new Response(
          JSON.stringify({
            plugins: [
              {
                name: 'demo-ext',
                source: 'gh:acme/demo-ext',
                description: 'Remote demo plugin',
                requires: ['java'],
              },
            ],
          }),
          { status: 200 },
        )) as unknown as typeof fetch;
      const catalog = await fetchPluginCatalog(
        'https://example.com/marketplace.json',
        mockCatalogFetch,
      );
      expect(catalog.length).toBe(1);
      expect(catalog.find((c) => c.name === 'demo-ext')?.source).toBe(
        'gh:acme/demo-ext',
      );

      let seenService = '';
      const host = new PluginHost({
        services: { 'exoproc.core': { tag: 'core-bridge-ready' } },
      });
      await host.initialize([
        defineExoprocPlugin({
          name: 'consumer',
          version: '0.1.0',
          setup(ctx) {
            seenService = ctx.requireService<{ tag: string }>(
              'exoproc.core',
            ).tag;
          },
        }),
      ]);
      expect(seenService).toBe('core-bridge-ready');
      expect(() => host.getContext().requireService('missing')).toThrow(
        /not available/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('loads zero-build single .ts plugin using Bun.plugin host modules and .c loader', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'exoproc-zero-build-'));
    try {
      const marker = { id: Math.random() };
      registerHostModules(
        {
          'exoproc:test-zero-build': { marker },
        },
        { name: 'exoproc-test-zero-build', enableCLoader: true },
      );

      writeFileSync(
        join(dir, 'detour.c'),
        'int hook_fn(int x) { return x * 2; }\n',
      );
      const pluginFile = join(dir, 'my-hook.ts');
      writeFileSync(
        pluginFile,
        `import { marker } from 'exoproc:test-zero-build';
import detourSrc from './detour.c';

export default {
  name: 'zero-build-hook',
  version: '0.1.0',
  api: { sameRef: marker, hasHook: detourSrc.includes('return x * 2') },
};
`,
      );

      expect(inferPluginName(pluginFile)).toBe('my-hook');
      const plugin = await loadPluginFromSource(pluginFile);
      expect(plugin.name).toBe('zero-build-hook');
      const api = plugin.api as { sameRef: unknown; hasHook: boolean };
      expect(api.sameRef).toBe(marker);
      expect(api.hasHook).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('enforces plugin engines.exoproc semver compatibility via Bun.semver', async () => {
    const host = new PluginHost({ hostVersion: '0.8.2' });
    await expect(
      host.initialize([
        defineExoprocPlugin({
          name: 'future-plugin',
          version: '1.0.0',
          engines: { exoproc: '>=9.0.0' },
        }),
      ]),
    ).rejects.toThrow(/requires exoproc ">=9.0.0"/);

    const compatible = new PluginHost({ hostVersion: '0.8.2' });
    await compatible.initialize([
      defineExoprocPlugin({
        name: 'ok-plugin',
        version: '1.0.0',
        engines: { exoproc: '>=0.8.0' },
      }),
    ]);
    expect(compatible.getContext().listPlugins()).toEqual(['ok-plugin']);
  });
});
