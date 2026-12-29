import { describe, expect, test } from 'bun:test';
import { X64Assembler } from 'exoproc-asm';
import {
  addRspRetThunk,
  buildAddRspRetBytes,
  buildFarRelayBytes,
  buildPivotJmpRegBytes,
  buildPivotPushRetBytes,
  buildRetBytes,
  buildRetImmBytes,
  buildSpinBytes,
  createHookBridgeThunk,
  createPipeBridgeThunk,
  defineThunk,
  encodeFarRelay,
  encodeRel32Call,
  encodeRel32Jump,
  farRelayThunk,
  ioExactThunk,
  isWithinRel32,
  linkX64,
  memCopyThunk,
  packCallArgs,
  pivotJmpRegThunk,
  pivotPushRetThunk,
  registerGlobalPrebound,
  registerModulePrebound,
  retImmThunk,
  retThunk,
  spinThunk,
  ThunkRegistry,
  type ThunkDef,
  type ThunkMemoryAdapter,
} from 'exoproc-thunks';
import { AddressAccessMap } from 'exoproc-utils';
import {
  buildCallBytes,
  buildCaptureAdapterThunkBytes,
  buildCaptureArgsBytes,
  maskFromArgTypes,
} from 'exoproc-thunks/machine-code';

function createMockMemory(base = 0x2000_0000n) {
  let cursor = base;
  const allocations = new Map<bigint, Uint8Array>();
  const freed: bigint[] = [];
  let allocCount = 0;
  let writeCount = 0;
  let allocHook: ((size: number, near?: bigint) => bigint | undefined) | null =
    null;
  let writeHook:
    ((address: bigint, bytes: Uint8Array) => Promise<void> | void) | null =
    null;

  const adapter: ThunkMemoryAdapter = {
    async alloc(size: number, near?: bigint): Promise<bigint> {
      allocCount++;
      const custom = allocHook?.(size, near);
      const addr = custom ?? cursor;
      if (custom === undefined) {
        cursor += BigInt(Math.max(0x10, Math.ceil(size / 16) * 16));
      }
      allocations.set(addr, new Uint8Array(size));
      return addr;
    },
    async write(address: bigint, bytes: Uint8Array): Promise<void> {
      writeCount++;
      if (writeHook) await writeHook(address, bytes);
      const slot = allocations.get(address);
      if (!slot) {
        throw new Error(`Write to unallocated 0x${address.toString(16)}`);
      }
      slot.set(bytes);
    },
    async free(address: bigint): Promise<boolean> {
      freed.push(address);
      return allocations.delete(address);
    },
  };

  return {
    adapter,
    allocations,
    freed,
    get allocCount() {
      return allocCount;
    },
    get writeCount() {
      return writeCount;
    },
    setAllocHook(fn: typeof allocHook) {
      allocHook = fn;
    },
    setWriteHook(fn: typeof writeHook) {
      writeHook = fn;
    },
  };
}

describe('exoproc-thunks: linking & primitives', () => {
  test('checks rel32 bounds and encodes jump/call/far-relay accurately', () => {
    expect(isWithinRel32(0x1000n, 0x1000n + 0x7fffffffn)).toBe(true);
    expect(isWithinRel32(0x1000n, 0x1000n + 0x80000000n)).toBe(false);
    expect(isWithinRel32(0x1000n, 0x1000n - 0x80000000n)).toBe(true);
    expect(isWithinRel32(0x1000n, 0x1000n - 0x80000001n)).toBe(false);

    const jmp = encodeRel32Jump(0x1000n, 0x1010n);
    expect(Array.from(jmp)).toEqual([0xe9, 0x0b, 0x00, 0x00, 0x00]);

    const call = encodeRel32Call(0x2000n, 0x1ff0n);
    expect(call[0]).toBe(0xe8);
    expect(new DataView(call.buffer).getInt32(1, true)).toBe(-21);

    expect(() => encodeRel32Jump(0x1000n, 0x5_0000_1000n)).toThrow(/rel32/);

    const target = 0x7ff8_1234_5678_9abcn;
    const relay = encodeFarRelay(target);
    expect(relay.length).toBe(14);
    expect(Array.from(relay.subarray(0, 6))).toEqual([
      0xff, 0x25, 0x00, 0x00, 0x00, 0x00,
    ]);
    expect(new DataView(relay.buffer).getBigUint64(6, true)).toBe(target);
  });

  test('links X64Assembler absolute64 and rip-relative32 external relocations', () => {
    const asm = new X64Assembler<string>();
    asm.movAddress('rax', 'absTarget');
    asm.callExternal('relTarget');
    const raw = asm.finish();

    const base = 0x2000_0000n;
    const absTarget = 0x7ff8_cafe_babe_0001n;
    const relTarget = 0x2000_0100n;

    const linked = linkX64(raw, base, asm.externalRelocations, (name) =>
      name === 'absTarget' ? absTarget : relTarget,
    );
    const view = new DataView(linked.buffer);

    const absRel = asm.externalRelocations.find(
      (r) => r.encoding === 'absolute64',
    )!;
    const ripRel = asm.externalRelocations.find(
      (r) => r.encoding === 'rip-relative32',
    )!;

    expect(view.getBigUint64(absRel.offset, true)).toBe(absTarget);
    const expectedDisp = Number(relTarget - (base + BigInt(ripRel.offset + 4)));
    expect(view.getInt32(ripRel.offset, true)).toBe(expectedDisp);

    expect(() =>
      linkX64(raw, base, asm.externalRelocations, () => 0x7ff8_0000_0000n),
    ).toThrow(/out of range/);
  });

  test('emits canonical primitive gadget bytes including disp8 and disp32 add rsp', () => {
    expect(Array.from(buildRetBytes())).toEqual([0xc3]);
    expect(Array.from(buildRetImmBytes(0))).toEqual([0xc3]);
    expect(Array.from(buildRetImmBytes(0x10))).toEqual([0xc2, 0x10, 0x00]);
    expect(Array.from(buildSpinBytes())).toEqual([0xeb, 0xfe]);
    expect(Array.from(buildPivotPushRetBytes('rbx'))).toEqual([0x53, 0xc3]);
    expect(Array.from(buildPivotJmpRegBytes('rax'))).toEqual([0xff, 0xe0]);

    // Compact disp8: add rsp, 0x28; ret
    expect(Array.from(buildAddRspRetBytes(0x28))).toEqual([
      0x48, 0x83, 0xc4, 0x28, 0xc3,
    ]);
    // Expanded disp32: add rsp, 0x100; ret
    expect(Array.from(buildAddRspRetBytes(0x100))).toEqual([
      0x48, 0x81, 0xc4, 0x00, 0x01, 0x00, 0x00, 0xc3,
    ]);
    expect(buildFarRelayBytes(0x1234n).length).toBe(14);

    expect(retThunk().key).toBe('ret:plain');
    expect(retImmThunk(0).key).toBe('ret:plain');
    expect(addRspRetThunk(0).key).toBe('ret:plain');
    expect(spinThunk().key).toBe('transfer:spin');
    expect(pivotPushRetThunk('rbx').key).toBe('pivot:push_ret:rbx');
    expect(pivotJmpRegThunk('r10').key).toBe('pivot:jmp_reg:r10');
    expect(farRelayThunk(0x4000n).key).toBe('transfer:far_relay:0x4000');
  });
});

describe('exoproc-thunks: ThunkRegistry', () => {
  test('reuses prebound system gadgets with zero allocation and never frees them', async () => {
    const mem = createMockMemory();
    const registry = new ThunkRegistry(mem.adapter);

    const sysRet = 0x7ff8_0010_0001n;
    registry.registerPrebound('ret:plain', sysRet, { size: 1 });

    const h1 = await registry.ensure(retThunk());
    const h2 = await registry.ensure(retThunk());

    expect(h1.address).toBe(sysRet);
    expect(h2.address).toBe(sysRet);
    expect(h1.prebound).toBe(true);
    expect(mem.allocCount).toBe(0);
    expect(registry.stats()).toEqual({
      total: 1,
      prebound: 1,
      allocated: 0,
      inFlight: 0,
      totalAllocatedBytes: 0,
    });

    await h1.release();
    await h2.release();
    await registry.dispose();
    expect(mem.freed).toEqual([]);
  });

  test('deduplicates concurrent in-flight installs into a single allocation', async () => {
    const mem = createMockMemory();
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    mem.setWriteHook(async () => {
      await writeGate;
    });

    const registry = new ThunkRegistry(mem.adapter);
    const def = addRspRetThunk(0x30);

    const p1 = registry.ensure(def);
    const p2 = registry.ensure(def);
    const p3 = registry.ensure(def);

    await Promise.resolve();
    releaseWrite();

    const [h1, h2, h3] = await Promise.all([p1, p2, p3]);
    expect(mem.allocCount).toBe(1);
    expect(mem.writeCount).toBe(1);
    expect(h1.address).toBe(h2.address);
    expect(h2.address).toBe(h3.address);

    // Releasing only 2 of 3 handles keeps the shared thunk alive.
    await h1.release();
    await h1.release(); // idempotent
    await h2.release();
    expect(mem.freed.length).toBe(0);

    await h3.release();
    expect(mem.freed).toEqual([h1.address]);
    expect(registry.has(def.key)).toBe(false);
  });

  test('links transitive requires dependencies and protects refCounts on release', async () => {
    const mem = createMockMemory(0x3000_0000n);
    const registry = new ThunkRegistry(mem.adapter);

    const helper: ThunkDef = {
      key: 'helper:shared',
      kind: 'callable',
      bytes: new Uint8Array([0x90, 0xc3]),
    };

    const makeCaller = (id: string): ThunkDef => ({
      key: `caller:${id}`,
      kind: 'callable',
      requires: [helper],
      size: 5,
      build: ({ baseAddress, addrOf }) =>
        encodeRel32Call(baseAddress, addrOf(helper)),
    });

    const c1 = await registry.ensure(makeCaller('one'));
    const c2 = await registry.ensure(makeCaller('two'));

    const helperAddr = registry.getAddress('helper:shared')!;
    expect(helperAddr).toBe(0x3000_0000n);
    // helper uploaded once + caller1 + caller2 = 3 allocations total
    expect(mem.allocCount).toBe(3);

    // Verify caller #1's rel32 call points straight at the shared helper
    const c1Bytes = mem.allocations.get(c1.address)!;
    expect(c1Bytes[0]).toBe(0xe8);
    const c1Disp = new DataView(c1Bytes.buffer).getInt32(1, true);
    expect(c1.address + 5n + BigInt(c1Disp)).toBe(helperAddr);

    // Release caller #1 -> caller #1 freed, shared helper still pinned by caller #2
    await c1.release();
    expect(mem.freed).toEqual([c1.address]);
    expect(registry.has('helper:shared')).toBe(true);

    // Release caller #2 -> caller #2 AND shared helper are freed
    await c2.release();
    expect(mem.freed).toEqual([c1.address, c2.address, helperAddr]);
    expect(registry.stats().allocated).toBe(0);
  });

  test('detects circular dependencies and rolls back failed installs cleanly', async () => {
    const mem = createMockMemory();
    const registry = new ThunkRegistry(mem.adapter);

    const a: ThunkDef = {
      key: 'cycle:a',
      kind: 'callable',
      bytes: new Uint8Array([0xc3]),
    };
    const b: ThunkDef = {
      key: 'cycle:b',
      kind: 'callable',
      requires: [a],
      bytes: new Uint8Array([0xc3]),
    };
    Object.assign(a, { requires: [b] });

    await expect(registry.ensure(a)).rejects.toThrow(/Circular/);

    const dep = spinThunk();
    const broken: ThunkDef = {
      key: 'broken:parent',
      kind: 'callable',
      requires: [dep],
      size: 4,
      build: () => new Uint8Array([1, 2, 3, 4, 5, 6]), // exceeds size!
    };
    await expect(registry.ensure(broken)).rejects.toThrow(/exceeding/);
    expect(registry.stats().allocated).toBe(0);
    expect(mem.allocations.size).toBe(0);
  });

  test('allocates a near copy when an existing thunk is outside rel32 range', async () => {
    const mem = createMockMemory(0x1000_0000n);
    const registry = new ThunkRegistry(mem.adapter);

    const def = spinThunk();
    const farHandle = await registry.ensure(def);
    expect(farHandle.address).toBe(0x1000_0000n);

    const remoteAnchor = 0x5_0000_0000n;
    expect(registry.getAddress(def.key, remoteAnchor)).toBeUndefined();

    mem.setAllocHook((_size, near) =>
      near !== undefined ? near + 0x1000n : undefined,
    );
    const nearHandle = await registry.ensure(def, { near: remoteAnchor });
    expect(nearHandle.address).toBe(remoteAnchor + 0x1000n);
    expect(isWithinRel32(remoteAnchor, nearHandle.address)).toBe(true);
    expect(mem.allocCount).toBe(2);

    // Asking again with a nearby anchor reuses the near copy.
    const nearHandle2 = await registry.ensure(def, {
      near: remoteAnchor + 0x2000n,
    });
    expect(nearHandle2.address).toBe(nearHandle.address);
    expect(mem.allocCount).toBe(2);

    await registry.dispose();
  });
});

describe('exoproc-thunks: ABI, call, and capture builders', () => {
  test('computes GPR/XMM mask and packs args into 8-byte slots', () => {
    expect(maskFromArgTypes(['u64', 'f64', 'ptr', 'f32', 'f64'])).toBe(0b1010);

    const packed = packCallArgs([0x1234n, 3.5, 0xabcd], ['u64', 'f64', 'ptr']);
    expect(packed.length).toBe(32); // padded to 4 register slots * 8 bytes
    expect(packed.readBigUInt64LE(0)).toBe(0x1234n);
    expect(packed.readDoubleLE(8)).toBe(3.5);
    expect(packed.readBigUInt64LE(16)).toBe(0xabcdn);
    expect(packed.readBigUInt64LE(24)).toBe(0n);
  });

  test('builds call/jump dispatchers and enforces safe staging & stack-arg rules', () => {
    const callBytes = buildCallBytes('rcx', 'rdx', 'r8', 0b0010, 'call');
    const jumpBytes = buildCallBytes('rcx', 'rdx', 'r8', 0b0000, 'jump');
    expect(callBytes[callBytes.length - 1]).toBe(0xc3); // ends with ret
    expect(jumpBytes.slice(-2)).toEqual(new Uint8Array([0xff, 0xe0])); // ends with jmp rax

    expect(() => buildCallBytes('rcx', 5n, 'r8', 0, 'jump')).toThrow(/jump/);
    expect(() => buildCallBytes('rbx', 'rdx', 'r8', 0)).toThrow(/overwritten/);
  });

  test('builds capture collector and tail-jump / stack-frame adapters', () => {
    const collector = buildCaptureArgsBytes(5, 0b0001);
    expect(collector[collector.length - 1]).toBe(0xc3);

    const nearAdapter = buildCaptureAdapterThunkBytes({
      args: ['u64', 'f64'],
      destination: 0x4000n,
      collectorAddress: 0x5000n,
    });
    expect(nearAdapter.slice(-2)).toEqual(new Uint8Array([0xff, 0xe0])); // tail jump

    const stackAdapter = buildCaptureAdapterThunkBytes({
      args: ['u64', 'u64', 'u64', 'u64', 'u64'],
      destination: 0x4000n,
      collectorAddress: 0x5000n,
    });
    expect(stackAdapter[stackAdapter.length - 1]).toBe(0xc3); // frame + call + ret
  });
});

describe('exoproc-thunks: defineThunk graph & auto-linking', () => {
  test('auto-discovers requires, deduplicates calls, and chooses rel32 vs far FF 15', async () => {
    const mem = createMockMemory(0x2000_0000n);
    const registry = new ThunkRegistry(mem.adapter);

    const helper = defineThunk('graph:add100', (t) => {
      t.asm((a) => {
        a.mov('eax', 'ecx');
        a.add('eax', 100);
      });
      t.exit(retThunk());
    });

    const caller = defineThunk('graph:double_add', (t) => {
      t.frame({ shadow: 0x20 }, () => {
        t.call(helper);
        t.asm((a) => a.mov('ecx', 'eax'));
        t.call(helper);
      });
      t.exit(retThunk());
    });

    expect(caller.requires?.map((d) => d.key)).toEqual(['graph:add100']);

    const h = await registry.load(caller);
    const helperAddr = registry.getAddress('graph:add100')!;
    expect(mem.allocCount).toBe(2);

    // Both calls inside caller should have been encoded as compact E8 rel32.
    const bytes = mem.allocations.get(h.address)!;
    const e8Offsets: number[] = [];
    for (let i = 0; i < bytes.length - 5; i++) {
      if (bytes[i] === 0xe8) {
        const disp = new DataView(bytes.buffer).getInt32(i + 1, true);
        if (h.address + BigInt(i + 5) + BigInt(disp) === helperAddr) {
          e8Offsets.push(i);
        }
      }
    }
    expect(e8Offsets.length).toBe(2);

    // When target is > 2GB away, caller automatically emits FF 15 [rip+disp32]
    // pointing at an embedded 8-byte slot holding the far 64-bit address.
    const farMem = createMockMemory(0x2000_0000n);
    const farRegistry = new ThunkRegistry(farMem.adapter);
    const farHelperAddr = 0x7ff8_cafe_1234_5678n;
    farRegistry.registerPrebound('graph:add100', farHelperAddr, {
      kind: 'callable',
    });

    const farHandle = await farRegistry.load(caller);
    const farBytes = farMem.allocations.get(farHandle.address)!;
    const ff15Index = farBytes.findIndex(
      (b, i) => b === 0xff && farBytes[i + 1] === 0x15,
    );
    expect(ff15Index).toBeGreaterThanOrEqual(0);
    const view = new DataView(farBytes.buffer);
    const disp = view.getInt32(ff15Index + 2, true);
    const slotOffset = ff15Index + 6 + disp;
    expect(view.getBigUint64(slotOffset, true)).toBe(farHelperAddr);
  });

  test('resolves embedded data, buffer, and import slots + auto gadget resolver', async () => {
    const mem = createMockMemory(0x4000_0000n);
    const registry = new ThunkRegistry(mem.adapter);

    const sysRet = 0x7ff8_0001_0000n;
    registry.useResolver((def) =>
      def.key === 'ret:plain' ? sysRet : undefined,
    );
    const fakeApi = 0x7ff8_dead_beef_0000n;
    registry.useImportResolver((spec) =>
      spec === 'kernel32!GetTickCount' ? fakeApi : undefined,
    );

    const retHandle = await registry.load(retThunk());
    expect(retHandle.address).toBe(sysRet);
    expect(retHandle.prebound).toBe(true);
    expect(mem.allocCount).toBe(0);

    const probe = defineThunk('graph:slots_demo', (t) => {
      const msg = t.asciiZ('exoproc');
      const scratch = t.buffer(16);
      const api = t.import('kernel32!GetTickCount');
      t.lea('rcx', msg);
      t.lea('rdx', scratch);
      t.callImport(api);
      t.exit(retThunk());
    });

    const h = await registry.load(probe);
    const out = mem.allocations.get(h.address)!;
    const view = new DataView(out.buffer);

    // Check `lea rcx, [rip+disp]` (48 8D 0D ...) resolves to "exoproc\0"
    expect(Array.from(out.subarray(0, 3))).toEqual([0x48, 0x8d, 0x0d]);
    const msgOffset = 7 + view.getInt32(3, true);
    expect(
      Buffer.from(out.subarray(msgOffset, msgOffset + 8)).toString('ascii'),
    ).toBe('exoproc\0');

    // Check `call [rip+disp]` (FF 15 ...) resolves to fakeApi qword slot
    expect(Array.from(out.subarray(14, 16))).toEqual([0xff, 0x15]);
    const apiSlotOffset = 20 + view.getInt32(16, true);
    expect(view.getBigUint64(apiSlotOffset, true)).toBe(fakeApi);
  });

  test('supports structured t.loop with breakIfZero', async () => {
    const mem = createMockMemory(0x5000_0000n);
    const registry = new ThunkRegistry(mem.adapter);

    const countdown = defineThunk('graph:countdown', (t) => {
      t.asm((a) => a.mov('eax', 'ecx'));
      t.loop((ctrl) => {
        ctrl.breakIfZero();
        t.asm((a) => a.sub('eax', 1));
      });
      t.exit(retThunk());
    });

    const h = await registry.load(countdown);
    const out = mem.allocations.get(h.address)!;
    // Contains `85 C0 0F 84` (test eax, eax; je rel32), `E9` back-edge, and `C3` (ret)
    expect(out.includes(0xc3)).toBe(true);
    expect(
      out.some(
        (b, i) =>
          b === 0x85 &&
          out[i + 1] === 0xc0 &&
          out[i + 2] === 0x0f &&
          out[i + 3] === 0x84,
      ),
    ).toBe(true);
    expect(out.includes(0xe9)).toBe(true);
  });

  test('composes NamedPipe bridge from shared io:exact and mem:copy_bytes thunks', async () => {
    const mem = createMockMemory(0x6000_0000n);
    const registry = new ThunkRegistry(mem.adapter);

    const fakeImports: Record<string, bigint> = {
      'kernel32!CreateFileA': 0x7ff8_0001_0001n,
      'kernel32!ReadFile': 0x7ff8_0001_0002n,
      'kernel32!WriteFile': 0x7ff8_0001_0003n,
      'kernel32!CloseHandle': 0x7ff8_0001_0004n,
      'kernel32!VirtualAlloc': 0x7ff8_0001_0005n,
      'kernel32!VirtualFree': 0x7ff8_0001_0006n,
      'kernel32!GetCurrentProcessId': 0x7ff8_0001_0007n,
    };
    registry.useImportResolver((spec) => fakeImports[spec]);

    // Pre-verify standalone reusable helpers
    const ioDef = ioExactThunk();
    const copyDef = memCopyThunk();
    expect(ioDef.key).toBe('io:exact');
    expect(copyDef.key).toBe('mem:copy_bytes');

    const b1 = createPipeBridgeThunk({ pipeName: '\\\\.\\pipe\\test_a' });
    const b2 = createPipeBridgeThunk({ pipeName: '\\\\.\\pipe\\test_b' });
    expect(b1.requires?.map((d) => d.key)).toEqual([
      'io:exact',
      'mem:copy_bytes',
    ]);

    const h1 = await registry.load(b1);
    expect(mem.allocCount).toBe(3); // io:exact + mem:copy_bytes + b1

    // Second bridge reuses the exact same io:exact and mem:copy_bytes!
    const h2 = await registry.load(b2);
    expect(mem.allocCount).toBe(4); // only +1 alloc for b2!

    await h1.release();
    expect(registry.has('io:exact')).toBe(true);
    expect(registry.has('mem:copy_bytes')).toBe(true);

    await h2.release();
    expect(registry.stats().allocated).toBe(0);
  });

  test('shares global gadgets across PIDs, isolates private allocs, and chains import resolvers', async () => {
    const accessMap = new AddressAccessMap();
    const memA = createMockMemory(0x1000_0000n);
    const memB = createMockMemory(0x2000_0000n);
    const regA = new ThunkRegistry(memA.adapter, { processId: 101, accessMap });
    const regB = new ThunkRegistry(memB.adapter, { processId: 202, accessMap });

    // Global system-DLL gadget visible to BOTH PID 101 and PID 202 (0B alloc)
    registerGlobalPrebound('ret:plain', 0x7ff8_0010_0001n, accessMap);
    expect((await regA.load(retThunk())).address).toBe(0x7ff8_0010_0001n);
    expect((await regB.load(retThunk())).address).toBe(0x7ff8_0010_0001n);
    expect(memA.allocCount).toBe(0);
    expect(memB.allocCount).toBe(0);

    // Private alloc in PID 101 is NOT visible to PID 202
    const spin = spinThunk();
    const spinA = await regA.load(spin);
    expect(regA.getAddress(spin.key)).toBe(spinA.address);
    expect(regB.getAddress(spin.key)).toBeUndefined();
    const spinB = await regB.load(spin);
    expect(spinB.address).not.toBe(spinA.address);
    expect(memA.allocCount).toBe(1);
    expect(memB.allocCount).toBe(1);

    // Non-clobbering chained import resolvers
    regA.useImportResolver((s) => (s === 'a!fn' ? 0xaaaabbbbn : undefined));
    regA.useImportResolver((s) => (s === 'b!fn' ? 0xccccddddn : undefined));
    const twoImports = defineThunk('graph:two_imports', (t) => {
      const a = t.import('a!fn');
      const b = t.import('b!fn');
      t.callImport(a);
      t.callImport(b);
      t.exit(retThunk());
    });
    const hImp = await regA.load(twoImports);
    const impBytes = memA.allocations.get(hImp.address)!;
    const impView = new DataView(impBytes.buffer);
    const slotA = 6 + impView.getInt32(2, true);
    const slotB = 12 + impView.getInt32(8, true);
    expect(impView.getBigUint64(slotA, true)).toBe(0xaaaabbbbn);
    expect(impView.getBigUint64(slotB, true)).toBe(0xccccddddn);

    await hImp.release();
    await spinA.release();
    await spinB.release();
    expect(accessMap.find(spin.key, 101)).toBeUndefined();
    expect(accessMap.find(spin.key, 202)).toBeUndefined();

    // Module-scoped gadget (e.g. user32.dll): reused ONLY in PIDs where loaded!
    registerModulePrebound(
      'transfer:spin',
      0x7ff8_9999_0001n,
      'user32.dll',
      accessMap,
    );
    accessMap.setProcessModules(101, [
      'ntdll.dll',
      'kernel32.dll',
      'user32.dll',
    ]);
    accessMap.setProcessModules(202, ['ntdll.dll', 'kernel32.dll']);
    const spin101 = await regA.load(spin);
    const spin202 = await regB.load(spin);
    expect(spin101.address).toBe(0x7ff8_9999_0001n);
    expect(spin101.prebound).toBe(true);
    expect(spin202.address).not.toBe(0x7ff8_9999_0001n);
    expect(spin202.prebound).toBe(false);
    await spin101.release();
    await spin202.release();
  });

  test('composes hook bridge thunks in lock and single-thread modes with pluggable locks', async () => {
    const fakeImports: Record<string, bigint> = {
      'kernel32!CreateFileA': 0x7ff8_0001_0001n,
      'kernel32!ReadFile': 0x7ff8_0001_0002n,
      'kernel32!WriteFile': 0x7ff8_0001_0003n,
      'kernel32!CloseHandle': 0x7ff8_0001_0004n,
      'kernel32!GetCurrentThreadId': 0x7ff8_0001_0005n,
      'kernel32!EnterCriticalSection': 0x7ff8_0001_0006n,
      'kernel32!LeaveCriticalSection': 0x7ff8_0001_0007n,
    };

    // 1) 'lock' mode pulls shared cs_lock + cs_unlock and deduplicates them across hooks
    const lockMem = createMockMemory(0x7000_0000n);
    const lockReg = new ThunkRegistry(lockMem.adapter);
    lockReg.useImportResolver((s) => fakeImports[s]);

    const bLock1 = createHookBridgeThunk({
      hookId: 1,
      trampoline: 0x1000_0000n,
      pipeName: '\\\\.\\pipe\\test_hook_lock',
      handleSlotAddr: 0x7100_0000n,
      concurrency: 'lock',
      criticalSectionAddr: 0x7100_0008n,
      argTypes: ['i32', 'i32'],
      returns: 'i32',
    });
    const bLock2 = createHookBridgeThunk({
      hookId: 2,
      trampoline: 0x1000_0100n,
      pipeName: '\\\\.\\pipe\\test_hook_lock',
      handleSlotAddr: 0x7100_0000n,
      concurrency: 'lock',
      criticalSectionAddr: 0x7100_0008n,
      argTypes: ['i32', 'i32', 'i32', 'i32', 'i32', 'i32'],
      returns: 'i32',
    });

    const hLock1 = await lockReg.load(bLock1);
    const allocsAfterFirst = lockMem.allocCount;
    expect(lockReg.has('hook:cs_lock:0x71000008')).toBe(true);
    expect(lockReg.has('hook:cs_unlock:0x71000008')).toBe(true);

    const hLock2 = await lockReg.load(bLock2);
    // 2nd hook reuses cs_lock, cs_unlock, shared_pipe, io:exact, call:dynamic, and js_dispatch
    expect(lockMem.allocCount).toBe(allocsAfterFirst + 1);
    // 6-arg stub is larger than 2-arg stub (exact dynamic arg capture, no fixed size)
    expect(lockMem.allocations.get(hLock2.address)!.length).toBeGreaterThan(
      lockMem.allocations.get(hLock1.address)!.length,
    );

    await hLock1.release();
    await hLock2.release();
    expect(lockReg.stats().allocated).toBe(0);

    // 2) 'single-thread' mode emits zero lock/unlock thunks
    const stMem = createMockMemory(0x7200_0000n);
    const stReg = new ThunkRegistry(stMem.adapter);
    stReg.useImportResolver((s) => fakeImports[s]);

    const bSingle = createHookBridgeThunk({
      hookId: 1,
      trampoline: 0x1000_0000n,
      pipeName: '\\\\.\\pipe\\test_hook_single',
      handleSlotAddr: 0x7300_0000n,
      concurrency: 'single-thread',
      argTypes: [],
      returns: 'i32',
    });
    const hSingle = await stReg.load(bSingle);
    expect(stMem.allocCount).toBe(allocsAfterFirst - 2); // no cs_lock, no cs_unlock
    await hSingle.release();
    expect(stReg.stats().allocated).toBe(0);

    // 3) 'lock' mode without criticalSectionAddr or custom thunks throws clearly
    expect(() =>
      createHookBridgeThunk({
        hookId: 3,
        trampoline: 0x1000_0200n,
        pipeName: '\\\\.\\pipe\\test_hook_invalid',
        handleSlotAddr: 0x7300_0000n,
        concurrency: 'lock',
        argTypes: ['i32'],
      }),
    ).toThrow(/criticalSectionAddr/);
  });
});
