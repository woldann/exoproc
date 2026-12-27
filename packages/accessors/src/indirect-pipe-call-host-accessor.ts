import {
  isMiddlewareAccessor,
  type IMemoryAccessor,
  type ISyncCallableMemoryAccessor,
} from 'bun-xffi';
import {
  BootstrapHostAccessor,
  HostAccessor,
  IndirectCallRedirectorAccessor,
  MachineCodePoolMiddleware,
  MarshallingCallableAccessor,
  MemcmpReadAccessor,
  MemsetWriteAccessor,
  ScannerMiddleware,
  ThrowingMemoryAccessor,
} from './middleware-accessor.js';
import {
  PipeCallAccessor,
  type PipeCallTransport,
} from './pipe-call-accessor.js';

/**
 * Full, `nthread`-free {@link HostAccessor} whose base call mechanism is a
 * {@link PipeCallAccessor} (a target thread already waiting inside a NamedPipe
 * `CALL (0x02)` / `RESUME (0x00)` loop, e.g. during a `jshook` hit or a
 * `PipeCallLoopAccessor` session).
 *
 * Builds the same indirect middleware pipeline as
 * {@link IndirectNThreadHostAccessor} — minus `nthread` and temp-file transfer
 * layers (RPM/WPM backend handles memory directly without hijack):
 * `IndirectCallRedirectorAccessor` → `MachineCodePoolMiddleware` →
 * `MemsetWriteAccessor` → `MemcmpReadAccessor` → `ScannerMiddleware` →
 * `MarshallingCallableAccessor`.
 *
 * All layers initialize lazily on first use, so pure pass-through JS hooks pay
 * zero `onInit()` overhead.
 */
export class IndirectPipeCallHostAccessor extends HostAccessor {
  public readonly pipeCall: PipeCallAccessor;
  private readonly bootstrapRoot: BootstrapHostAccessor;

  constructor(
    pidOrBackend: number | IMemoryAccessor,
    transport: PipeCallTransport,
  ) {
    const pid =
      typeof pidOrBackend === 'number' ? pidOrBackend : pidOrBackend.processId;
    super(new ThrowingMemoryAccessor(pid));

    const bootstrap = new BootstrapHostAccessor(pid, this);
    this.bootstrapRoot = bootstrap;
    const pipeCall = new PipeCallAccessor(pidOrBackend, transport, bootstrap);
    bootstrap.backend = pipeCall as unknown as ISyncCallableMemoryAccessor;

    const redirector = new IndirectCallRedirectorAccessor(
      pipeCall as unknown as ISyncCallableMemoryAccessor,
      bootstrap,
    );
    const machineCodePool = new MachineCodePoolMiddleware(
      redirector,
      bootstrap,
    );
    const memsetWrite = new MemsetWriteAccessor(machineCodePool, bootstrap);
    const memcmpRead = new MemcmpReadAccessor(memsetWrite, bootstrap);
    const scanner = new ScannerMiddleware(memcmpRead, bootstrap);
    const marshalling = new MarshallingCallableAccessor(scanner, bootstrap);

    this.backend = marshalling;
    let b: ISyncCallableMemoryAccessor = marshalling;
    while (isMiddlewareAccessor(b)) {
      b = b.backend;
    }
    if (b) {
      this._processId = b.processId;
    }

    this.pipeCall = pipeCall;
  }

  protected override async onInit(): Promise<void> {
    await this.bootstrapRoot.init();
  }

  protected override onInitSync(): void {
    this.bootstrapRoot.initSync();
  }

  override async deinit(): Promise<void> {
    try {
      await super.deinit();
    } finally {
      try {
        await this.bootstrapRoot.deinit();
      } catch {
        // ignore teardown errors if target thread already exited
      }
      this.pipeCall.close();
    }
  }

  override deinitSync(): void {
    try {
      super.deinitSync();
    } finally {
      try {
        this.bootstrapRoot.deinitSync();
      } catch {
        // ignore teardown errors if target thread already exited
      }
      this.pipeCall.close();
    }
  }
}
