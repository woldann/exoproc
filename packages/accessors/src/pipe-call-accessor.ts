import {
  MiddlewareAccessor,
  RemoteMemoryAccessor,
  normalizeType,
  resolveAddress,
  type AddressLike,
  type CCallResult,
  type CFunction,
  type CTypeOrString,
  type ICallableMemoryAccessor,
  type IMemoryAccessor,
} from 'bun-xffi';

/**
 * Low-level RPC transport implemented by any pipe loop running inside a target
 * thread (e.g. `DetourInterceptManager` while a hook hit is parked on the pipe,
 * or a standalone pipe-call loop thread without `nthread`).
 */
export interface PipeCallTransport {
  /** Invokes `fnAddress` with raw 64-bit GPR arguments on the waiting thread. */
  call(fnAddress: bigint, args: readonly bigint[]): Promise<bigint>;
}

function normalizeCallArg(arg: unknown): bigint {
  if (arg === null || arg === undefined) return 0n;
  if (typeof arg === 'bigint') return BigInt.asUintN(64, arg);
  if (typeof arg === 'boolean') return arg ? 1n : 0n;
  if (typeof arg === 'number')
    return BigInt.asUintN(64, BigInt(Math.trunc(arg)));
  return BigInt.asUintN(64, BigInt(resolveAddress(arg)));
}

function convertReturnValue(raw: bigint, returns?: CTypeOrString): CCallResult {
  const u64 = BigInt.asUintN(64, raw);
  const type = normalizeType(returns ?? 'ptr');
  switch (type) {
    case 'void':
      return undefined;
    case 'bool':
      return u64 !== 0n;
    case 'i8':
      return Number(BigInt.asIntN(8, u64));
    case 'u8':
      return Number(BigInt.asUintN(8, u64));
    case 'i16':
      return Number(BigInt.asIntN(16, u64));
    case 'u16':
      return Number(BigInt.asUintN(16, u64));
    case 'i32':
      return Number(BigInt.asIntN(32, u64));
    case 'u32':
      return Number(BigInt.asUintN(32, u64));
    case 'i64':
      return BigInt.asIntN(64, u64);
    case 'u64':
      return u64;
    case 'f32': {
      const buf = new ArrayBuffer(4);
      const dv = new DataView(buf);
      dv.setUint32(0, Number(BigInt.asUintN(32, u64)), true);
      return dv.getFloat32(0, true);
    }
    case 'f64': {
      const buf = new ArrayBuffer(8);
      const dv = new DataView(buf);
      dv.setBigUint64(0, u64, true);
      return dv.getFloat64(0, true);
    }
    default:
      return Number(u64);
  }
}

/**
 * Composable, `nthread`-free callable accessor that dispatches `call()` over a
 * `PipeCallTransport` (a target thread already waiting in a NamedPipe command
 * loop) while forwarding memory operations (`read`, `write`, `alloc`, `free`,
 * `protect`, `query`, `scan`) to a lock-free backend (defaults to a
 * `RemoteMemoryAccessor` using RPM/WPM/VirtualAllocEx).
 */
export class PipeCallAccessor
  extends MiddlewareAccessor
  implements ICallableMemoryAccessor
{
  private readonly transport: PipeCallTransport;
  private readonly ownsBackend: boolean;

  constructor(
    pidOrBackend: number | IMemoryAccessor,
    transport: PipeCallTransport,
    root?: ConstructorParameters<typeof MiddlewareAccessor>[1],
  ) {
    const backend =
      typeof pidOrBackend === 'number'
        ? new RemoteMemoryAccessor(pidOrBackend)
        : pidOrBackend;
    super(
      backend as unknown as ConstructorParameters<typeof MiddlewareAccessor>[0],
      root as unknown as ConstructorParameters<typeof MiddlewareAccessor>[1],
    );
    this.transport = transport;
    this.ownsBackend = typeof pidOrBackend === 'number';
  }

  public override get processId(): number {
    return this.root ? this.root.processId : this.backend.processId;
  }

  /** Raw 64-bit RPC call by virtual address on the waiting target thread. */
  public async callRaw(
    fnAddress: AddressLike | bigint,
    ...args: unknown[]
  ): Promise<bigint> {
    const addr =
      typeof fnAddress === 'bigint'
        ? BigInt.asUintN(64, fnAddress)
        : BigInt.asUintN(64, BigInt(resolveAddress(fnAddress)));
    const vals = args.map(normalizeCallArg);
    return await this.transport.call(addr, vals);
  }

  /** Executes a typed `CFunction` directly on the waiting target thread. */
  public override async call(
    func: CFunction,
    ...args: unknown[]
  ): Promise<CCallResult> {
    const fnAddr = BigInt.asUintN(64, BigInt(resolveAddress(func)));
    const vals = args.map(normalizeCallArg);
    const raw = await this.transport.call(fnAddr, vals);
    return convertReturnValue(raw, func.returns);
  }

  /** Closes the backing `RemoteMemoryAccessor` handle if owned by this instance. */
  public override close(): void {
    if (this.ownsBackend && 'close' in this.backend) {
      const closable = this.backend as { close?: () => void };
      if (typeof closable.close === 'function') {
        closable.close();
      }
    }
  }
}
