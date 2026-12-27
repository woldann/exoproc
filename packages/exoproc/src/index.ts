export * from './setup/index.js';
export * from './doctor/index.js';
export * from './commands/native.js';
export * from './commands/plugin.js';

// Unified core submodules bundled into exoproc
export * as mcp from './mcp/index.js';
export * as pluginSdk from 'exoproc-plugin-sdk';
export * as win32 from 'bun-winapi';
export * as xffi from 'bun-xffi';
export * as minhook from 'bun-minhook';
export * as nthread from 'bun-nthread';
export * as thunks from 'exoproc-thunks';
export * as hooks from 'exoproc-hooks';
export * as capstone from 'bun-capstone';
export * as ipc from 'exoproc-ipc';
export * as asm from 'exoproc-asm';
export * as accessors from 'exoproc-accessors';
export * as utils from 'exoproc-utils';
