import { dlopen, type FFITypeOrString, type Pointer } from 'bun:ffi';
import {
  createCFunction,
  type CFunction,
  type IFunction,
  functionRegistry,
} from './cfunction.js';
import { resolveAddress } from './ffi.js';
import { type IPointer, NativePointer } from './pointer.js';

/**
 * Defines a native function signature without requiring a 'ptr'.
 */
export type CImportSymbol = Omit<IFunction, 'ptr'>;

export type CImportSymbols = Record<string, CImportSymbol>;

export type CImportLibrarySymbol = CFunction;

export type CImportLibrarySymbols<T extends Record<string, CImportSymbol>> = {
  [K in keyof T]: CImportLibrarySymbol;
};

export interface CImportLibrary<T extends Record<string, CImportSymbol>> {
  readonly symbols: CImportLibrarySymbols<T>;
  readonly library: string[];
  readonly defFiles?: string[];
  readonly dummySymbols?: Set<string>;
  readonly knownToLinker?: boolean;
  baseAddress?: IPointer;
  close(): void;
}

export interface CImportOptions {
  library?: string[];
  suffix?: string;
  /**
   * Set when `library` names a DLL the target toolchain's linker already
   * has import knowledge of (used by `cjitopen()` when linking C snippets).
   */
  knownToLinker?: boolean;
}

const DEFAULT_FALLBACK_LIBS = ['msvcrt.dll', 'kernel32.dll', 'ntdll.dll'];

interface Kernel32Loader {
  LoadLibraryA: (name: Buffer) => Pointer | null;
  GetProcAddress: (mod: Pointer, name: Buffer) => Pointer | null;
}

let _loader: Kernel32Loader | undefined;

function getKernel32Loader(): Kernel32Loader {
  if (!_loader) {
    const { symbols } = dlopen('kernel32.dll', {
      LoadLibraryA: { args: ['cstring'], returns: 'ptr' },
      GetProcAddress: { args: ['ptr', 'cstring'], returns: 'ptr' },
    });
    _loader = symbols as unknown as Kernel32Loader;
  }
  return _loader;
}

const _moduleCache = new Map<string, Pointer>();

function loadDllHandle(lib: string, suffix: string): Pointer | null {
  const dllName =
    suffix && !lib.toLowerCase().endsWith(suffix.toLowerCase())
      ? `${lib}${suffix}`
      : lib;
  const cacheKey = dllName.toLowerCase();
  const cached = _moduleCache.get(cacheKey);
  if (cached) return cached;

  const handle = getKernel32Loader().LoadLibraryA(
    Buffer.from(`${dllName}\0`, 'utf8'),
  );
  if (handle && Number(handle) !== 0) {
    _moduleCache.set(cacheKey, handle);
    return handle;
  }
  return null;
}

/**
 * Resolves native Win32 exports directly via `LoadLibraryA` + `GetProcAddress`
 * (zero TinyCC compilation, zero temporary `.c`/`.def` files) and wraps each
 * export in a `CFunction`.
 */
export function cimport<T extends Record<string, CImportSymbol>>(
  symbols: T,
  options?: CImportOptions | string[],
): CImportLibrary<T> {
  const opts = Array.isArray(options) ? { library: options } : options || {};
  const libs = opts.library
    ? Array.isArray(opts.library)
      ? opts.library
      : [opts.library]
    : [];
  const suffix = opts.suffix ?? '.dll';

  const searchLibs = libs.length > 0 ? libs : DEFAULT_FALLBACK_LIBS;
  let loadedModules: Array<{ name: string; handle: Pointer }> | undefined;
  const ensureLoadedModules = () => {
    if (!loadedModules) {
      loadedModules = [];
      for (const lib of searchLibs) {
        const handle = loadDllHandle(lib, suffix);
        if (handle) loadedModules.push({ name: lib, handle });
      }
    }
    return loadedModules;
  };

  const dummySymbols = new Set<string>();
  const resolved = new Map<string, CFunction>();
  const symbolNames = Object.keys(symbols);

  const resolveSymbol = (name: string): CFunction | undefined => {
    const existing = resolved.get(name);
    if (existing) return existing;
    const sym = symbols[name];
    if (!sym) return undefined;

    const { GetProcAddress } = getKernel32Loader();
    const modules = ensureLoadedModules();
    const nameBuf = Buffer.from(`${name}\0`, 'utf8');
    let realPtr: Pointer | null = null;
    let resolvedLib = libs.join(',') || 'unknown';

    for (const mod of modules) {
      const addr = GetProcAddress(mod.handle, nameBuf);
      if (addr && Number(addr) !== 0) {
        realPtr = addr;
        resolvedLib = mod.name;
        break;
      }
    }

    const isDummy = !realPtr;
    if (isDummy) {
      dummySymbols.add(name);
    }
    const finalPtr = (realPtr ?? 0) as Pointer;

    const fn = createCFunction(
      finalPtr,
      [sym.returns || 'void', (sym.args as FFITypeOrString[]) || []],
      isDummy
        ? () => {
            throw new Error(`${name} is not supported on this platform`);
          }
        : undefined,
      name,
    );
    if (!isDummy) {
      functionRegistry.set(BigInt(resolveAddress(finalPtr)), {
        name,
        library: resolvedLib,
      });
    }
    resolved.set(name, fn);
    return fn;
  };

  const wrappedTarget: Record<string, unknown> = {};
  Object.defineProperty(wrappedTarget, 'library', {
    value: libs,
    enumerable: false,
    writable: false,
    configurable: true,
  });

  const wrappedResult = new Proxy(wrappedTarget, {
    get(target, prop) {
      if (typeof prop === 'string' && prop in symbols) {
        return resolveSymbol(prop);
      }
      return Reflect.get(target, prop);
    },
    has(target, prop) {
      return (typeof prop === 'string' && prop in symbols) || prop in target;
    },
    ownKeys() {
      return symbolNames;
    },
    getOwnPropertyDescriptor(_target, prop) {
      if (typeof prop === 'string' && prop in symbols) {
        return {
          enumerable: true,
          configurable: true,
          value: resolveSymbol(prop),
        };
      }
      return undefined;
    },
  });

  let _baseAddress: IPointer | undefined;

  return {
    symbols: wrappedResult as CImportLibrarySymbols<T>,
    library: libs,
    defFiles: [],
    dummySymbols,
    knownToLinker: !!opts.knownToLinker,
    get baseAddress(): IPointer {
      if (_baseAddress) return _baseAddress;
      const modules = ensureLoadedModules();
      _baseAddress = new NativePointer(
        modules.length === 1 ? modules[0]!.handle : 0,
      );
      return _baseAddress;
    },
    set baseAddress(value: IPointer) {
      _baseAddress = value;
    },
    close() {
      // Loaded DLL handles are cached process-wide; nothing to unlink or free.
    },
  };
}
