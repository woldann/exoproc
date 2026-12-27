import { FFIType } from 'bun:ffi';
import { Advapi32Dll } from './advapi32.js';
import { CapstoneDll } from './capstone.js';
import { getWin32DllFileName } from './constants.js';
import { Gdi32Dll } from './gdi32.js';
import { Kernel32Dll } from './kernel32.js';
import { MsvcrtDll } from './msvcrt.js';
import { NodeDll } from './node.js';
import { NtdllDll } from './ntdll.js';
import { PsapiDll } from './psapi.js';
import { createWin32FunctionReferences } from './types.js';
import { User32Dll } from './user32.js';
import { Ws2_32Dll } from './ws2_32.js';

export const Win32Dlls = [
  Kernel32Dll,
  NtdllDll,
  MsvcrtDll,
  User32Dll,
  Gdi32Dll,
  Advapi32Dll,
  PsapiDll,
  CapstoneDll,
  Ws2_32Dll,
  NodeDll,
] as const;

export const Win32DllByName = new Map(
  Win32Dlls.map((dll) => [getWin32DllFileName(dll), dll]),
);

export interface ResolvedWin32Abi {
  /** Owning DLL file name (e.g. `"user32.dll"`, `"kernel32.dll"`). */
  dll: string;
  /** Exact exported function name. */
  name: string;
  /** Argument CType / string descriptors from `win32-abi`. */
  args: readonly string[];
  /** Return CType / string descriptor from `win32-abi`. */
  returns: string;
}

/**
 * Resolves a Win32/CRT/Winsock function signature and owning DLL from the
 * canonical `Win32Dlls` manifests.
 *
 * - Supports `"module.dll!Func"`, `"module!Func"`, and bare `"Func"`.
 * - If a caller specifies the wrong DLL (e.g. `"kernel32!SendMessageA"`),
 *   falls back across all registered DLLs so the true owner (`"user32.dll"`)
 *   is still discovered.
 */
export function resolveWin32Abi(spec: string): ResolvedWin32Abi | undefined {
  const trimmed = spec.trim();
  if (!trimmed || /^-?0x[0-9a-fA-F]+$/.test(trimmed) || /^\d+$/.test(trimmed)) {
    return undefined;
  }

  let requestedMod: string | undefined;
  let fnName = trimmed;
  if (trimmed.includes('!')) {
    const [rawMod, rawFn] = trimmed.split('!', 2);
    if (!rawMod || !rawFn) return undefined;
    requestedMod = rawMod.toLowerCase().replace(/\.dll$/i, '');
    fnName = rawFn;
  }

  const readFromDll = (
    dll: (typeof Win32Dlls)[number],
  ): ResolvedWin32Abi | undefined => {
    const defs = dll.definitions as Record<
      string,
      { args: readonly unknown[]; returns: unknown } | undefined
    >;
    const def = defs[fnName];
    if (!def || !Array.isArray(def.args)) return undefined;
    const FFI_TYPE_NAMES: Record<number, string> = {
      [FFIType.char]: 'char',
      [FFIType.int8_t]: 'i8',
      [FFIType.uint8_t]: 'u8',
      [FFIType.int16_t]: 'i16',
      [FFIType.uint16_t]: 'u16',
      [FFIType.int32_t]: 'i32',
      [FFIType.uint32_t]: 'u32',
      [FFIType.int64_t]: 'i64',
      [FFIType.uint64_t]: 'u64',
      [FFIType.double]: 'f64',
      [FFIType.float]: 'f32',
      [FFIType.bool]: 'bool',
      [FFIType.ptr]: 'ptr',
      [FFIType.void]: 'void',
      [FFIType.cstring]: 'cstring',
      [FFIType.function]: 'function',
      [FFIType.buffer]: 'buffer',
    };

    function formatAbiType(type: unknown): string {
      if (typeof type === 'number') {
        return FFI_TYPE_NAMES[type] ?? String(type);
      }
      if (typeof type === 'string') {
        const asNum = Number(type);
        if (type !== '' && Number.isInteger(asNum) && asNum in FFI_TYPE_NAMES) {
          return FFI_TYPE_NAMES[asNum]!;
        }
        return type;
      }
      return String(type);
    }

    return {
      dll: getWin32DllFileName(dll),
      name: fnName,
      args: def.args.map(formatAbiType),
      returns: formatAbiType(def.returns),
    };
  };

  if (requestedMod) {
    const exact = Win32Dlls.find(
      (d) =>
        getWin32DllFileName(d)
          .toLowerCase()
          .replace(/\.dll$/i, '') === requestedMod,
    );
    if (exact) {
      const hit = readFromDll(exact);
      if (hit) return hit;
    }
  }

  for (const dll of Win32Dlls) {
    const hit = readFromDll(dll);
    if (hit) return hit;
  }
  return undefined;
}

/**
 * Typed function references generated from the canonical DLL definitions.
 */
export const Win32Api = {
  kernel32: createWin32FunctionReferences(Kernel32Dll),
  ntdll: createWin32FunctionReferences(NtdllDll),
  msvcrt: createWin32FunctionReferences(MsvcrtDll),
  user32: createWin32FunctionReferences(User32Dll),
  gdi32: createWin32FunctionReferences(Gdi32Dll),
  advapi32: createWin32FunctionReferences(Advapi32Dll),
  psapi: createWin32FunctionReferences(PsapiDll),
  capstone: createWin32FunctionReferences(CapstoneDll),
  ws2_32: createWin32FunctionReferences(Ws2_32Dll),
  node: createWin32FunctionReferences(NodeDll),
} as const;
