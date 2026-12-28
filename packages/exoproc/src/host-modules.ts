import * as accessors from 'exoproc-accessors';
import * as asm from 'exoproc-asm';
import * as capstone from 'bun-capstone';
import * as hooks from 'exoproc-hooks';
import * as ipc from 'exoproc-ipc';
import * as minhook from 'bun-minhook';
import * as nthread from 'bun-nthread';
import * as pluginSdk from 'exoproc-plugin-sdk';
import * as thunks from 'exoproc-thunks';
import * as utils from 'exoproc-utils';
import * as win32Abi from 'win32-abi';
import * as winapi from 'bun-winapi';
import * as xffi from 'bun-xffi';
import * as zod from 'zod';
import { createSdkServices } from './sdk.js';

let initialized = false;

/**
 * Registers all Exoproc core packages and `zod` via `Bun.plugin` so external
 * plugins (even single unbuilt `.ts` files) and `exoproc run` scripts can
 * `import` them directly against the host's live AOT singletons with zero
 * `node_modules` and zero build step.
 */
export function ensureExoprocHostModules(): void {
  if (initialized) return;
  initialized = true;

  const sdk = createSdkServices();
  pluginSdk.registerHostModules(
    {
      'exoproc-plugin-sdk': pluginSdk,
      'exoproc:sdk': sdk,
      'exoproc:host': {
        sdk,
        pluginSdk,
        zod,
      },
      'bun-xffi': xffi,
      'bun-winapi': winapi,
      'bun-nthread': nthread,
      'bun-minhook': minhook,
      'bun-capstone': capstone,
      'exoproc-accessors': accessors,
      'exoproc-hooks': hooks,
      'exoproc-thunks': thunks,
      'exoproc-ipc': ipc,
      'exoproc-asm': asm,
      'exoproc-utils': utils,
      'win32-abi': win32Abi,
      zod,
    },
    { name: 'exoproc-host-modules', enableCLoader: true },
  );
}
