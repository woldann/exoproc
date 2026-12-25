#!/usr/bin/env bun
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { getSharedIpcServer } from 'exoproc-ipc';
import { createMcpServerAsync } from './server.js';

export * from './server.js';
export * from './tools/index.js';
export * as ipc from 'exoproc-ipc';

export async function main(argv: string[] = process.argv.slice(2)) {
  const pipeIdx = argv.findIndex((a) => a === '--pipe');
  if (pipeIdx !== -1 && argv[pipeIdx + 1]) {
    process.env.EXOPROC_PIPE = argv[pipeIdx + 1];
    getSharedIpcServer({ name: argv[pipeIdx + 1] });
  }
  const extraPluginSources: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--plugin' && argv[i + 1]) {
      extraPluginSources.push(argv[++i]!);
    }
  }
  const { server, host } = await createMcpServerAsync({
    loadConfigured: true,
    extraPluginSources,
  });
  const dispose = () => {
    void host.dispose().finally(() => process.exit(0));
  };
  process.once('SIGINT', dispose);
  process.once('SIGTERM', dispose);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error('Fatal exoproc MCP server error:', err);
    process.exit(1);
  });
}
