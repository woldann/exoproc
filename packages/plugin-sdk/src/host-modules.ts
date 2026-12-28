/**
 * Bun-native host module sharing via `Bun.plugin`.
 *
 * Registers host-bundled modules (e.g. `exoproc-plugin-sdk`, `bun-winapi`,
 * `bun-xffi`, `zod`) as virtual runtime modules so external plugins — even
 * single unbuilt `.ts` files with zero `node_modules` — receive the exact live
 * singletons compiled into the host AOT binary.
 */

const registeredModules = new Set<string>();
let cLoaderRegistered = false;

export interface RegisterHostModulesOptions {
  /** Plugin name shown in Bun diagnostics. */
  name?: string;
  /** Allow plugins/scripts to `import src from './detour.c'` as a raw string. Defaults to `true`. */
  enableCLoader?: boolean;
}

/**
 * Registers virtual modules with `Bun.plugin` idempotently.
 * Specifiers already registered in this process are skipped so repeated calls
 * (e.g. across CLI dispatch or multiple tests) stay cheap and leak-free.
 */
export function registerHostModules(
  modules: Record<string, Record<string, unknown>>,
  options: RegisterHostModulesOptions = {},
): string[] {
  const pending: Array<[string, Record<string, unknown>]> = [];
  for (const [specifier, mod] of Object.entries(modules)) {
    if (!mod || registeredModules.has(specifier)) continue;
    pending.push([specifier, mod]);
  }
  const wantCLoader = (options.enableCLoader ?? true) && !cLoaderRegistered;

  if (pending.length === 0 && !wantCLoader) {
    return [];
  }

  Bun.plugin({
    name: options.name ?? 'exoproc-host-modules',
    setup(build) {
      for (const [specifier, mod] of pending) {
        build.module(specifier, () => ({
          exports: mod,
          loader: 'object',
        }));
      }
      if (wantCLoader) {
        build.onLoad({ filter: /\.c$/i }, async (args) => ({
          contents: `export default ${JSON.stringify(await Bun.file(args.path).text())};`,
          loader: 'js',
        }));
      }
    },
  });

  const added: string[] = [];
  for (const [specifier] of pending) {
    registeredModules.add(specifier);
    added.push(specifier);
  }
  if (wantCLoader) {
    cLoaderRegistered = true;
  }
  return added;
}

/**
 * Returns the list of host module specifiers registered in this process.
 */
export function getRegisteredHostModules(): string[] {
  return Array.from(registeredModules);
}

/**
 * Checks whether a host version satisfies a plugin's semver range using `Bun.semver`.
 */
export function isHostVersionCompatible(
  hostVersion: string,
  requiredRange: string | undefined,
): boolean {
  if (!requiredRange || !requiredRange.trim()) return true;
  return Bun.semver.satisfies(hostVersion, requiredRange.trim());
}
