import { X64Assembler, type X64Register64 } from 'exoproc-asm';
import {
  encodeRel32Call,
  encodeRel32Jump,
  isWithinRel32,
  REL32_MAX,
  REL32_MIN,
} from './linking.js';
import type { ThunkBuildContext, ThunkDef, ThunkKind } from './types.js';

const REG64_CODE: Readonly<Record<X64Register64, number>> = {
  rax: 0,
  rcx: 1,
  rdx: 2,
  rbx: 3,
  rsp: 4,
  rbp: 5,
  rsi: 6,
  rdi: 7,
  r8: 8,
  r9: 9,
  r10: 10,
  r11: 11,
  r12: 12,
  r13: 13,
  r14: 14,
  r15: 15,
};

/** Handle to an embedded data or writable buffer slot inside a thunk. */
export interface ThunkDataSlot {
  readonly kind: 'data';
  readonly id: number;
  readonly align: number;
  readonly bytes: Uint8Array;
}

/** Handle to an 8-byte resolved import slot inside a thunk's data table. */
export interface ThunkImportSlot {
  readonly kind: 'import';
  readonly id: number;
  readonly spec: string;
}

export interface ThunkFrameOptions {
  /** Callee-saved registers to preserve across the frame. */
  readonly save?: readonly X64Register64[];
  /** Shadow/local stack space to reserve (default: `0x20` when omitted). */
  readonly shadow?: number;
}

export interface DefineThunkOptions {
  readonly kind?: ThunkKind;
}

/** Handle to a local code label inside `defineThunk`. */
export interface ThunkLabel {
  readonly id: number;
}

type Op =
  | { readonly op: 'raw'; readonly bytes: Uint8Array }
  | { readonly op: 'callDep'; readonly dep: ThunkDef }
  | { readonly op: 'jumpDep'; readonly dep: ThunkDef }
  | { readonly op: 'exit'; readonly dep: ThunkDef }
  | {
      readonly op: 'leaSlot';
      readonly reg: X64Register64;
      readonly slot: ThunkDataSlot | ThunkImportSlot;
    }
  | {
      readonly op: 'loadSlot';
      readonly reg: X64Register64;
      readonly slot: ThunkDataSlot | ThunkImportSlot;
    }
  | { readonly op: 'callSlot'; readonly slot: ThunkImportSlot }
  | { readonly op: 'jmpSlot'; readonly slot: ThunkImportSlot }
  | { readonly op: 'label'; readonly id: number }
  | { readonly op: 'jmpLabel'; readonly id: number }
  | { readonly op: 'jeLabel'; readonly id: number }
  | { readonly op: 'jneLabel'; readonly id: number }
  | { readonly op: 'jaLabel'; readonly id: number }
  | { readonly op: 'testZeroEaxJe'; readonly id: number };

export interface ThunkLoopControl {
  /** Breaks out of the enclosing `t.loop(...)` immediately. */
  break(): void;
  /** Jumps straight back to the loop header. */
  continue(): void;
  /** Breaks out of the loop when `eax === 0`. */
  breakIfZero(): void;
}

/**
 * Declarative builder passed to `defineThunk(key, (t) => ...)`.
 *
 * - No manual byte offsets (`baseAddress + 4n`).
 * - No manual `requires: [...]` lists (`t.call` / `t.jump` / `t.exit` register deps automatically).
 * - No manual `rel32` vs `abs64` math (emits compact `E8`/`E9 rel32` when within ±2GB,
 *   otherwise emits register-preserving `FF 15`/`FF 25 [rip+disp32]` through a local slot).
 * - First-class `t.asciiZ`, `t.buffer`, `t.data`, `t.qword`, and `t.import` slots.
 */
export class ThunkBuilder {
  private readonly ops: Op[] = [];
  private readonly deps = new Map<string, ThunkDef>();
  private readonly imports = new Set<string>();
  private readonly slots: Array<ThunkDataSlot | ThunkImportSlot> = [];
  private nextSlotId = 0;
  private nextLabelId = 0;

  /** Emits typed x64 instructions via `exoproc-asm`. */
  public asm(emit: (a: X64Assembler) => void): this {
    const a = new X64Assembler();
    emit(a);
    const bytes = a.finish();
    if (a.externalRelocations.length > 0) {
      throw new Error(
        'Use t.call/t.jump/t.lea/t.callImport for external targets inside defineThunk()',
      );
    }
    if (bytes.length > 0) {
      this.ops.push({ op: 'raw', bytes });
    }
    return this;
  }

  /** Appends raw machine-code bytes. */
  public raw(bytes: Uint8Array | readonly number[]): this {
    const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (arr.length > 0) this.ops.push({ op: 'raw', bytes: arr });
    return this;
  }

  /** Emits a single `ret` (`C3`). */
  public ret(): this {
    return this.raw([0xc3]);
  }

  /** Allocates an embedded raw byte slot inside this thunk. */
  public data(bytes: Uint8Array | readonly number[], align = 1): ThunkDataSlot {
    const arr =
      bytes instanceof Uint8Array
        ? new Uint8Array(bytes)
        : new Uint8Array(bytes);
    const slot: ThunkDataSlot = {
      kind: 'data',
      id: this.nextSlotId++,
      align: Math.max(1, align),
      bytes: arr,
    };
    this.slots.push(slot);
    return slot;
  }

  /** Allocates a null-terminated ASCII string slot inside this thunk. */
  public asciiZ(text: string): ThunkDataSlot {
    const buf = new Uint8Array(text.length + 1);
    for (let i = 0; i < text.length; i++) {
      buf[i] = text.charCodeAt(i) & 0xff;
    }
    return this.data(buf, 1);
  }

  /** Allocates a zero-initialized writable buffer slot (8-byte aligned). */
  public buffer(size: number, align = 8): ThunkDataSlot {
    if (!Number.isInteger(size) || size <= 0) {
      throw new RangeError(
        `buffer size must be a positive integer, got ${size}`,
      );
    }
    return this.data(new Uint8Array(size), align);
  }

  /** Allocates an 8-byte aligned constant qword slot. */
  public qword(value: bigint | number): ThunkDataSlot {
    const buf = new Uint8Array(8);
    new DataView(buf.buffer).setBigUint64(
      0,
      BigInt.asUintN(64, BigInt(value)),
      true,
    );
    return this.data(buf, 8);
  }

  /**
   * Declares an external import slot (e.g. `'kernel32!CreateFileA'`).
   * Automatically resolved via `registry.useImportResolver(...)` or
   * `options.imports` during `ensure()`/`load()`.
   */
  public import(spec: string): ThunkImportSlot {
    const existing = this.slots.find(
      (s): s is ThunkImportSlot => s.kind === 'import' && s.spec === spec,
    );
    if (existing) return existing;
    this.imports.add(spec);
    const slot: ThunkImportSlot = {
      kind: 'import',
      id: this.nextSlotId++,
      spec,
    };
    this.slots.push(slot);
    return slot;
  }

  /** Calls another `ThunkDef`, auto-registering it as a dependency. */
  public call(dep: ThunkDef): this {
    this.deps.set(dep.key, dep);
    this.ops.push({ op: 'callDep', dep });
    return this;
  }

  /** Tail-jumps to another `ThunkDef`, auto-registering it as a dependency. */
  public jump(dep: ThunkDef): this {
    this.deps.set(dep.key, dep);
    this.ops.push({ op: 'jumpDep', dep });
    return this;
  }

  /**
   * Selects the thunk's exit strategy.
   * - `ret:plain` inlines `C3` (1B, zero dependency).
   * - `transfer:spin` inlines `EB FE` (2B, zero dependency).
   * - Any other `ThunkDef` (e.g. `addRspRetThunk(0x28)`, `farRelayThunk(...)`)
   *   is auto-registered and tail-jumped to without clobbering `rax`.
   */
  public exit(dep: ThunkDef): this {
    if (dep.key === 'ret:plain') {
      this.ops.push({ op: 'exit', dep });
      return this;
    }
    if (dep.key === 'transfer:spin') {
      this.ops.push({ op: 'exit', dep });
      return this;
    }
    this.deps.set(dep.key, dep);
    this.ops.push({ op: 'jumpDep', dep });
    return this;
  }

  /** Emits `lea <reg>, [rip + slot]`. */
  public lea(reg: X64Register64, slot: ThunkDataSlot | ThunkImportSlot): this {
    this.ops.push({ op: 'leaSlot', reg, slot });
    return this;
  }

  /** Emits `mov <reg>, qword ptr [rip + slot]`. */
  public load(reg: X64Register64, slot: ThunkDataSlot | ThunkImportSlot): this {
    this.ops.push({ op: 'loadSlot', reg, slot });
    return this;
  }

  /** Emits `call qword ptr [rip + importSlot]` (preserves all registers). */
  public callImport(slot: ThunkImportSlot): this {
    this.ops.push({ op: 'callSlot', slot });
    return this;
  }

  /** Emits `jmp qword ptr [rip + importSlot]` (preserves all registers). */
  public jumpImport(slot: ThunkImportSlot): this {
    this.ops.push({ op: 'jmpSlot', slot });
    return this;
  }

  /**
   * Wraps `body` in a 16-byte-aligned Win64 stack frame (saves listed
   * callee-saved registers, reserves shadow space, and restores them in reverse
   * order). Does NOT emit `ret` so you can choose any `t.exit(...)`.
   */
  public frame(options: ThunkFrameOptions, body: () => void): this {
    const save = options.save ?? [];
    let stackBytes = options.shadow ?? 0x20;
    // On function entry rsp % 16 === 8; keep rsp % 16 === 0 inside body.
    if (((8 + save.length * 8 + stackBytes) & 0xf) !== 0) {
      stackBytes += 8;
    }

    this.asm((a) => {
      for (const reg of save) a.push(reg);
      if (stackBytes > 0) a.sub('rsp', stackBytes);
    });
    body();
    this.asm((a) => {
      if (stackBytes > 0) a.add('rsp', stackBytes);
      for (let i = save.length - 1; i >= 0; i--) {
        a.pop(save[i]!);
      }
    });
    return this;
  }

  /** Creates a local code label usable with `bind`/`jmp`/`je`/`jne`/`ja`. */
  public createLabel(): ThunkLabel {
    return { id: this.nextLabelId++ };
  }

  public bind(label: ThunkLabel): this {
    this.ops.push({ op: 'label', id: label.id });
    return this;
  }

  public jmp(label: ThunkLabel): this {
    this.ops.push({ op: 'jmpLabel', id: label.id });
    return this;
  }

  public je(label: ThunkLabel): this {
    this.ops.push({ op: 'jeLabel', id: label.id });
    return this;
  }

  public jne(label: ThunkLabel): this {
    this.ops.push({ op: 'jneLabel', id: label.id });
    return this;
  }

  public ja(label: ThunkLabel): this {
    this.ops.push({ op: 'jaLabel', id: label.id });
    return this;
  }

  /** Branches to `label` when `eax === 0`. */
  public jeZeroEax(label: ThunkLabel): this {
    this.ops.push({ op: 'testZeroEaxJe', id: label.id });
    return this;
  }

  /** Wraps `body` in a structured loop with `ctrl.break()` / `ctrl.continue()`. */
  public loop(body: (ctrl: ThunkLoopControl) => void): this {
    const headId = this.nextLabelId++;
    const endId = this.nextLabelId++;
    this.ops.push({ op: 'label', id: headId });
    body({
      break: () => {
        this.ops.push({ op: 'jmpLabel', id: endId });
      },
      continue: () => {
        this.ops.push({ op: 'jmpLabel', id: headId });
      },
      breakIfZero: () => {
        this.ops.push({ op: 'testZeroEaxJe', id: endId });
      },
    });
    this.ops.push({ op: 'jmpLabel', id: headId });
    this.ops.push({ op: 'label', id: endId });
    return this;
  }

  /** @internal Finalizes the declarative graph into a `ThunkDef`. */
  public _finalize(key: string, options: DefineThunkOptions): ThunkDef {
    const ops = [...this.ops];
    const requires = Array.from(this.deps.values());
    const slots = [...this.slots];
    const importSpecs = Array.from(this.imports);
    const maxSize = computeUpperBoundSize(ops, slots);

    const def: ThunkDef & { __imports?: readonly string[] } = {
      key,
      kind: options.kind ?? 'callable',
      size: maxSize,
      ...(requires.length > 0 ? { requires } : {}),
      ...(importSpecs.length > 0 ? { __imports: importSpecs } : {}),
      build: (ctx: ThunkBuildContext): Uint8Array =>
        emitLinked(ops, slots, ctx, maxSize),
    };
    return def;
  }
}

function alignUp(value: number, alignment: number): number {
  if (alignment <= 1) return value;
  const rem = value % alignment;
  return rem === 0 ? value : value + (alignment - rem);
}

function computeUpperBoundSize(
  ops: readonly Op[],
  slots: readonly (ThunkDataSlot | ThunkImportSlot)[],
): number {
  let codeBytes = 0;
  let extraFarSlots = 0;
  for (const op of ops) {
    switch (op.op) {
      case 'raw':
        codeBytes += op.bytes.length;
        break;
      case 'callDep':
      case 'jumpDep':
        // Worst case: 6-byte `FF 15`/`FF 25 disp32` + 1 aligned 8-byte slot.
        codeBytes += 6;
        extraFarSlots++;
        break;
      case 'exit':
        codeBytes += op.dep.key === 'ret:plain' ? 1 : 2;
        break;
      case 'leaSlot':
      case 'loadSlot':
        codeBytes += 7;
        break;
      case 'callSlot':
      case 'jmpSlot':
        codeBytes += 6;
        break;
      case 'label':
        break;
      case 'jmpLabel':
      case 'jeLabel':
      case 'jneLabel':
      case 'jaLabel':
        codeBytes += 6;
        break;
      case 'testZeroEaxJe':
        // test eax, eax (2B) + je rel32 (6B)
        codeBytes += 8;
        break;
    }
  }

  let dataBytes = alignUp(codeBytes, 8);
  for (const slot of slots) {
    dataBytes = alignUp(dataBytes, slot.kind === 'import' ? 8 : slot.align);
    dataBytes += slot.kind === 'import' ? 8 : slot.bytes.length;
  }
  dataBytes = alignUp(dataBytes, 8);
  dataBytes += extraFarSlots * 8;
  return Math.max(1, dataBytes);
}

function emitRipMemOp(
  opcode: number,
  reg: X64Register64,
): { bytes: number[]; dispOffset: number } {
  const code = REG64_CODE[reg];
  const rex = code >= 8 ? 0x4c : 0x48;
  const modrm = ((code & 7) << 3) | 0x05;
  return {
    bytes: [rex, opcode, modrm, 0, 0, 0, 0],
    dispOffset: 3,
  };
}

function writeDisp32(
  buf: Uint8Array,
  dispOffset: number,
  targetOffset: number,
): void {
  const nextRipOffset = dispOffset + 4;
  const delta = BigInt(targetOffset - nextRipOffset);
  if (delta < REL32_MIN || delta > REL32_MAX) {
    throw new RangeError(
      `Local RIP-relative displacement out of range: ${delta}`,
    );
  }
  new DataView(buf.buffer, buf.byteOffset, buf.byteLength).setInt32(
    dispOffset,
    Number(delta),
    true,
  );
}

function emitLinked(
  ops: readonly Op[],
  slots: readonly (ThunkDataSlot | ThunkImportSlot)[],
  ctx: ThunkBuildContext,
  maxSize: number,
): Uint8Array {
  const code: number[] = [];
  const labelOffsets = new Map<number, number>();
  const labelFixups: Array<{ dispOffset: number; labelId: number }> = [];
  const slotFixups: Array<{ dispOffset: number; slotId: number }> = [];
  const farTargetFixups: Array<{ dispOffset: number; address: bigint }> = [];

  for (const op of ops) {
    const curAddr = ctx.baseAddress + BigInt(code.length);
    switch (op.op) {
      case 'raw':
        for (const b of op.bytes) code.push(b);
        break;
      case 'exit':
        if (op.dep.key === 'ret:plain') {
          code.push(0xc3);
        } else {
          code.push(0xeb, 0xfe);
        }
        break;
      case 'callDep': {
        const target = ctx.addrOf(op.dep);
        if (isWithinRel32(curAddr + 5n, target)) {
          const enc = encodeRel32Call(curAddr, target);
          for (const b of enc) code.push(b);
        } else {
          const dispOffset = code.length + 2;
          code.push(0xff, 0x15, 0, 0, 0, 0);
          farTargetFixups.push({ dispOffset, address: target });
        }
        break;
      }
      case 'jumpDep': {
        const target = ctx.addrOf(op.dep);
        if (isWithinRel32(curAddr + 5n, target)) {
          const enc = encodeRel32Jump(curAddr, target);
          for (const b of enc) code.push(b);
        } else {
          const dispOffset = code.length + 2;
          code.push(0xff, 0x25, 0, 0, 0, 0);
          farTargetFixups.push({ dispOffset, address: target });
        }
        break;
      }
      case 'leaSlot': {
        const enc = emitRipMemOp(0x8d, op.reg);
        slotFixups.push({
          dispOffset: code.length + enc.dispOffset,
          slotId: op.slot.id,
        });
        code.push(...enc.bytes);
        break;
      }
      case 'loadSlot': {
        const enc = emitRipMemOp(0x8b, op.reg);
        slotFixups.push({
          dispOffset: code.length + enc.dispOffset,
          slotId: op.slot.id,
        });
        code.push(...enc.bytes);
        break;
      }
      case 'callSlot': {
        slotFixups.push({ dispOffset: code.length + 2, slotId: op.slot.id });
        code.push(0xff, 0x15, 0, 0, 0, 0);
        break;
      }
      case 'jmpSlot': {
        slotFixups.push({ dispOffset: code.length + 2, slotId: op.slot.id });
        code.push(0xff, 0x25, 0, 0, 0, 0);
        break;
      }
      case 'label':
        labelOffsets.set(op.id, code.length);
        break;
      case 'jmpLabel':
        labelFixups.push({ dispOffset: code.length + 1, labelId: op.id });
        code.push(0xe9, 0, 0, 0, 0);
        break;
      case 'jeLabel':
        labelFixups.push({ dispOffset: code.length + 2, labelId: op.id });
        code.push(0x0f, 0x84, 0, 0, 0, 0);
        break;
      case 'jneLabel':
        labelFixups.push({ dispOffset: code.length + 2, labelId: op.id });
        code.push(0x0f, 0x85, 0, 0, 0, 0);
        break;
      case 'jaLabel':
        labelFixups.push({ dispOffset: code.length + 2, labelId: op.id });
        code.push(0x0f, 0x87, 0, 0, 0, 0);
        break;
      case 'testZeroEaxJe':
        code.push(0x85, 0xc0); // test eax, eax
        labelFixups.push({ dispOffset: code.length + 2, labelId: op.id });
        code.push(0x0f, 0x84, 0, 0, 0, 0);
        break;
    }
  }

  // Place data, import, and implicit far-target slots after code.
  const dataParts: number[] = [...code];
  const slotOffsets = new Map<number, number>();
  const padTo = (align: number) => {
    const target = alignUp(dataParts.length, align);
    while (dataParts.length < target) dataParts.push(0);
  };

  if (slots.length > 0 || farTargetFixups.length > 0) {
    padTo(8);
  }
  for (const slot of slots) {
    padTo(slot.kind === 'import' ? 8 : slot.align);
    slotOffsets.set(slot.id, dataParts.length);
    if (slot.kind === 'import') {
      const addr = ctx.resolveImport(slot.spec);
      const q = new Uint8Array(8);
      new DataView(q.buffer).setBigUint64(0, BigInt.asUintN(64, addr), true);
      dataParts.push(...q);
    } else {
      dataParts.push(...slot.bytes);
    }
  }

  const farSlotOffsets: number[] = [];
  if (farTargetFixups.length > 0) {
    padTo(8);
    for (const fix of farTargetFixups) {
      farSlotOffsets.push(dataParts.length);
      const q = new Uint8Array(8);
      new DataView(q.buffer).setBigUint64(
        0,
        BigInt.asUintN(64, fix.address),
        true,
      );
      dataParts.push(...q);
    }
  }

  if (dataParts.length > maxSize) {
    throw new RangeError(
      `defineThunk output (${dataParts.length}B) exceeded reserved bound (${maxSize}B)`,
    );
  }

  const out = new Uint8Array(dataParts);
  for (const lf of labelFixups) {
    const target = labelOffsets.get(lf.labelId);
    if (target === undefined) {
      throw new Error(`Missing local label ${lf.labelId}`);
    }
    writeDisp32(out, lf.dispOffset, target);
  }
  for (const sf of slotFixups) {
    const target = slotOffsets.get(sf.slotId);
    if (target === undefined) {
      throw new Error(`Missing data/import slot ${sf.slotId}`);
    }
    writeDisp32(out, sf.dispOffset, target);
  }
  for (let i = 0; i < farTargetFixups.length; i++) {
    writeDisp32(out, farTargetFixups[i]!.dispOffset, farSlotOffsets[i]!);
  }
  return out;
}

/**
 * Defines a reusable, self-linking thunk node whose dependencies (`requires`),
 * byte size, data/import slots, and `rel32`/`abs64` calls are computed
 * automatically.
 */
export function defineThunk(
  key: string,
  build: (t: ThunkBuilder) => void,
  options: DefineThunkOptions = {},
): ThunkDef {
  const builder = new ThunkBuilder();
  build(builder);
  return builder._finalize(key, options);
}
