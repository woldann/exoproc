import * as accessors from 'exoproc-accessors';
import * as asm from 'exoproc-asm';
import * as capstone from 'bun-capstone';
import * as hooks from 'exoproc-hooks';
import * as ipc from 'exoproc-ipc';
import * as minhook from 'bun-minhook';
import * as nthread from 'bun-nthread';
import * as thunks from 'exoproc-thunks';
import * as utils from 'exoproc-utils';
import * as winapi from 'bun-winapi';
import * as xffi from 'bun-xffi';

/**
 * Low-level engine namespace map exposed to plugins via
 * `ctx.getService('exoproc.sdk')` so external plugins execute directly against
 * the host's AOT-compiled packages with zero `node_modules`.
 */
export function createSdkServices() {
  return {
    xffi,
    winapi,
    nthread,
    thunks,
    minhook,
    accessors,
    hooks,
    capstone,
    asm,
    ipc,
    utils,
  };
}

export type ExoprocSdkServices = ReturnType<typeof createSdkServices>;
