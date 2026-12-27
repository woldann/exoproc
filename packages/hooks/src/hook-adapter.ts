import * as Native from 'bun-winapi';
import {
  DetourInterceptManager,
  type DetourInterceptOptions,
} from './detour-intercept.js';
import {
  InterceptDetourManager,
  type InterceptDetourOptions,
} from './intercept-detour.js';

/**
 * Runtime capability check: returns `true` when `manager` natively implements
 * the `nhook`-style `InterceptHookManager` contract (`poll`, `resume`,
 * `callOriginal`, `getOriginalArgs`).
 */
export function isInterceptHookManager(
  manager: Native.HookManager<any>,
): manager is Native.InterceptHookManager<any, any> {
  const candidate = manager as Partial<Native.InterceptHookManager<any, any>>;
  return (
    typeof candidate.poll === 'function' &&
    typeof candidate.resume === 'function' &&
    typeof candidate.callOriginal === 'function' &&
    typeof candidate.getOriginalArgs === 'function'
  );
}

/**
 * Ensures any `HookManager` supports `nhook`-style JS hooks:
 * - Already an `InterceptHookManager` (e.g. `nhook`) -> returned directly.
 * - Detour-only manager (e.g. `MinHook`) -> wrapped in `DetourInterceptManager`.
 */
export function asInterceptHookManager(
  manager: Native.HookManager<any>,
  options?: DetourInterceptOptions,
): Native.InterceptHookManager<any, any> {
  if (isInterceptHookManager(manager)) {
    return manager;
  }
  return new DetourInterceptManager(
    manager as Native.HookManager<Native.DetourHook>,
    options,
  );
}

/**
 * Ensures any `HookManager` supports raw/shellcode detour hooks:
 * - Intercept-only manager (e.g. `nhook`) -> wrapped in `InterceptDetourManager`.
 * - Detour manager (e.g. `MinHook`) -> returned directly.
 */
export function asDetourHookManager(
  manager: Native.HookManager<any>,
  options?: InterceptDetourOptions,
): Native.HookManager<Native.DetourHook> {
  if (isInterceptHookManager(manager)) {
    return new InterceptDetourManager(manager, options);
  }
  return manager as Native.HookManager<Native.DetourHook>;
}
