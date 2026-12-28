import { type Pointer, toArrayBuffer } from 'bun:ffi';
import {
  alignUp,
  resolveArenaAddress,
  type AddressLike,
  type IStructArena,
  type StructAllocation,
} from 'bun-xffi';

interface FreeBlock {
  offset: number;
  size: number;
}

interface LiveSlot {
  readonly offset: number;
  readonly size: number;
  revoked: boolean;
}

export interface NShmArenaSlab {
  readonly targetView: number;
  readonly localView: number;
  readonly localMappingHandle: number;
  readonly size: number;
  readonly freeList: FreeBlock[];
  readonly liveSlots: Map<number, LiveSlot>;
  disposed: boolean;
}

export interface NShmArenaStats {
  readonly slabCount: number;
  readonly totalBytes: number;
  readonly usedBytes: number;
  readonly freeBytes: number;
  readonly liveCount: number;
}

/**
 * Cross-process shared-memory slab allocator implementing {@link IStructArena}.
 *
 * Slabs are mapped once via `NShm` (host `localView` + target `targetView` over
 * the same physical RAM). Every subsequent `alloc()` / `free()` is a pure
 * synchronous JS freelist operation with zero remote syscalls:
 *
 * - `allocation.address` is `targetView + offset` (directly usable in target calls).
 * - `allocation.view` wraps `localView + offset` (~1 ns synchronous host R/W).
 * - Freed or reset slots are marked `revoked` so stale structs throw cleanly
 *   instead of silently corrupting memory.
 */
export class NShmArena implements IStructArena {
  private readonly slabs: NShmArenaSlab[] = [];

  get isReady(): boolean {
    return this.slabs.some((s) => !s.disposed);
  }

  /** Registers a newly mapped shared-memory slab with this arena. */
  addSlab(
    targetView: number,
    localView: number,
    localMappingHandle: number,
    size: number,
  ): NShmArenaSlab {
    const slab: NShmArenaSlab = {
      targetView,
      localView,
      localMappingHandle,
      size,
      freeList: [{ offset: 0, size }],
      liveSlots: new Map(),
      disposed: false,
    };
    this.slabs.push(slab);
    return slab;
  }

  /** Returns all slabs owned by this arena (for cleanup on `NShm` close). */
  getSlabs(): readonly NShmArenaSlab[] {
    return this.slabs;
  }

  /** Allocates `size` zero-initialized bytes from an existing shared slab. */
  alloc(size: number, align = 8): StructAllocation {
    const requested = Math.max(size, 1);
    const alignedSize = alignUp(requested, 8);
    const effectiveAlign = Math.max(align, 8);

    for (const slab of this.slabs) {
      if (slab.disposed) continue;
      const hit = this.tryAllocFromSlab(
        slab,
        requested,
        alignedSize,
        effectiveAlign,
      );
      if (hit) return hit;
    }

    const stats = this.stats();
    if (stats.slabCount === 0) {
      throw new Error(
        'NShmArena has no mapped slabs yet. Call await nshm.ensureArena() or enter via run()/execute_code first.',
      );
    }
    throw new Error(
      `NShmArena exhausted (requested ${alignedSize} B, free ${stats.freeBytes} / ${stats.totalBytes} B across ${stats.slabCount} slab(s)). Free unused structs, call arena.reset(), or call await nshm.growArena().`,
    );
  }

  private tryAllocFromSlab(
    slab: NShmArenaSlab,
    requestedSize: number,
    alignedSize: number,
    align: number,
  ): StructAllocation | null {
    for (let i = 0; i < slab.freeList.length; i++) {
      const block = slab.freeList[i]!;
      const alignedOffset = alignUp(block.offset, align);
      const padding = alignedOffset - block.offset;
      const needed = padding + alignedSize;
      if (block.size < needed) continue;

      const tailOffset = alignedOffset + alignedSize;
      const tailSize = block.size - needed;

      const replacements: FreeBlock[] = [];
      if (padding > 0) {
        replacements.push({ offset: block.offset, size: padding });
      }
      if (tailSize > 0) {
        replacements.push({ offset: tailOffset, size: tailSize });
      }
      slab.freeList.splice(i, 1, ...replacements);

      const address = slab.targetView + alignedOffset;
      const localAddr = slab.localView + alignedOffset;
      const slot: LiveSlot = {
        offset: alignedOffset,
        size: alignedSize,
        revoked: false,
      };
      slab.liveSlots.set(address, slot);

      const ab = toArrayBuffer(localAddr as Pointer, 0, requestedSize);
      new Uint8Array(ab).fill(0);

      return {
        address,
        view: new DataView(ab),
        buffer: Buffer.from(ab),
        arena: this,
        isRevoked: () => slot.revoked || slab.disposed,
      };
    }
    return null;
  }

  /** Releases a previously allocated target address back to its slab's freelist. */
  free(address: AddressLike): void {
    const addr = resolveArenaAddress(address);
    for (const slab of this.slabs) {
      const slot = slab.liveSlots.get(addr);
      if (!slot) continue;
      slot.revoked = true;
      slab.liveSlots.delete(addr);
      this.insertFreeBlock(slab, { offset: slot.offset, size: slot.size });
      return;
    }
  }

  /** Revokes all live structs and resets every active slab back to 100% free. */
  reset(): void {
    for (const slab of this.slabs) {
      for (const slot of slab.liveSlots.values()) {
        slot.revoked = true;
      }
      slab.liveSlots.clear();
      slab.freeList.length = 0;
      if (!slab.disposed) {
        slab.freeList.push({ offset: 0, size: slab.size });
      }
    }
  }

  /** Marks all slabs disposed and revokes all live structs. */
  markDisposed(): void {
    for (const slab of this.slabs) {
      slab.disposed = true;
      for (const slot of slab.liveSlots.values()) {
        slot.revoked = true;
      }
      slab.liveSlots.clear();
      slab.freeList.length = 0;
    }
  }

  /** Returns current usage statistics across all slabs. */
  stats(): NShmArenaStats {
    let slabCount = 0;
    let totalBytes = 0;
    let freeBytes = 0;
    let liveCount = 0;
    for (const slab of this.slabs) {
      if (slab.disposed) continue;
      slabCount++;
      totalBytes += slab.size;
      liveCount += slab.liveSlots.size;
      for (const block of slab.freeList) {
        freeBytes += block.size;
      }
    }
    return {
      slabCount,
      totalBytes,
      usedBytes: totalBytes - freeBytes,
      freeBytes,
      liveCount,
    };
  }

  /** Checks whether `address` lies inside any active slab of this arena. */
  ownsAddress(address: AddressLike): boolean {
    const addr = resolveArenaAddress(address);
    for (const slab of this.slabs) {
      if (slab.disposed) continue;
      if (addr >= slab.targetView && addr < slab.targetView + slab.size) {
        return true;
      }
    }
    return false;
  }

  /** Returns the host-side `localView` pointer for an address inside any active slab. */
  getLocalView(address: AddressLike): number | null {
    const addr = resolveArenaAddress(address);
    for (const slab of this.slabs) {
      if (slab.disposed) continue;
      if (addr >= slab.targetView && addr < slab.targetView + slab.size) {
        return slab.localView + (addr - slab.targetView);
      }
    }
    return null;
  }

  private insertFreeBlock(slab: NShmArenaSlab, block: FreeBlock): void {
    let idx = 0;
    while (
      idx < slab.freeList.length &&
      slab.freeList[idx]!.offset < block.offset
    ) {
      idx++;
    }
    slab.freeList.splice(idx, 0, block);

    // Coalesce with next block
    const next = slab.freeList[idx + 1];
    if (next && block.offset + block.size === next.offset) {
      block.size += next.size;
      slab.freeList.splice(idx + 1, 1);
    }

    // Coalesce with previous block
    if (idx > 0) {
      const prev = slab.freeList[idx - 1]!;
      if (prev.offset + prev.size === block.offset) {
        prev.size += block.size;
        slab.freeList.splice(idx, 1);
      }
    }
  }
}
