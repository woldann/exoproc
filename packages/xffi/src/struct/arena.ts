import { ptr as bunPtr } from 'bun:ffi';
import { resolveAddress } from '../ffi.js';
import type { AddressLike } from '../pointer.js';

/**
 * Memory slice returned by an {@link IStructArena}.
 */
export interface StructAllocation {
  /** Native virtual address representing this slice. */
  readonly address: number;
  /** Host-side DataView backed by the same physical bytes as `address`. */
  readonly view: DataView;
  /** Optional Node Buffer over the same backing bytes. */
  readonly buffer?: Buffer;
  /** Owning arena, used by `struct.dispose()` / `struct.freeSync()`. */
  readonly arena?: IStructArena;
  /** Optional liveness check invoked before accessing a revocable slot. */
  readonly isRevoked?: () => boolean;
}

/**
 * Synchronous memory allocator backing {@link Struct} instances.
 */
export interface IStructArena {
  /** Allocates `size` zero-initialized bytes aligned to `align` (default 8). */
  alloc(size: number, align?: number): StructAllocation;
  /** Releases a previously allocated address back to this arena. */
  free(address: AddressLike): void;
  /** Returns `true` if `address` lies inside memory owned by this arena. */
  ownsAddress?(address: AddressLike): boolean;
}

/** Type guard for {@link IStructArena}. */
export function isStructArena(value: unknown): value is IStructArena {
  return (
    !!value &&
    typeof value === 'object' &&
    typeof (value as IStructArena).alloc === 'function' &&
    typeof (value as IStructArena).free === 'function'
  );
}

/** Type guard for {@link StructAllocation}. */
export function isStructAllocation(value: unknown): value is StructAllocation {
  return (
    !!value &&
    typeof value === 'object' &&
    typeof (value as StructAllocation).address === 'number' &&
    (value as StructAllocation).view instanceof DataView
  );
}

/**
 * Default struct arena backed by ordinary host-process `Buffer` allocations.
 * Garbage collection reclaims memory automatically; `free()` is a no-op.
 */
export class LocalStructArena implements IStructArena {
  alloc(size: number, _align = 8): StructAllocation {
    const byteLength = Math.max(size, 1);
    const buffer = Buffer.alloc(byteLength);
    const view = new DataView(buffer.buffer, buffer.byteOffset, byteLength);
    return {
      address: Number(bunPtr(buffer)),
      view,
      buffer,
      arena: this,
    };
  }

  free(_address: AddressLike): void {
    // Host Buffers are reclaimed automatically by the GC.
  }
}

/** Shared singleton arena used when no ambient or explicit arena is supplied. */
export const localStructArena = new LocalStructArena();

/**
 * Helper to extract a raw numeric address for freeing inside custom arenas.
 */
export function resolveArenaAddress(address: AddressLike): number {
  return resolveAddress(address);
}
