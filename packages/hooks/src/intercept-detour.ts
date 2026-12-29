import * as Native from 'bun-winapi';
import {
  createCFunction,
  resolveAddress,
  type CFunction,
  type CMachineCode,
  type CTypeOrString,
  type ICallableMemoryAccessor,
  type IMemoryAccessor,
} from 'bun-xffi';

export interface InterceptDetourOptions {
  /**
   * Optional accessor used to invoke the detour `CFunction` when a hit arrives
   * (defaults to the hook's own `memory` accessor). Useful when the underlying
   * `InterceptHookManager` has already parked the hook's thread.
   */
  callAccessor?: ICallableMemoryAccessor;
}

/**
 * `DetourHook` handle wrapping any `InterceptHookManager` hit-based hook (such
 * as `nhook`). Callers drive it identically to `MinHookInstance`:
 * `hook.enable(detourFn)` / `hook.disable()` / `hook.destroy()`.
 */
export class InterceptDetourHook<TInner extends Native.Hook = Native.Hook>
  extends Native.DetourHook
{
  public readonly inner: TInner;

  constructor(
    manager: InterceptDetourManager<TInner>,
    memory: IMemoryAccessor,
    target: Native.HookTarget,
    inner: TInner,
  ) {
    super(manager, memory, target);
    this.inner = inner;
  }
}

function toRawUint64(value: unknown): bigint {
  if (typeof value === 'bigint') return BigInt.asUintN(64, value);
  if (typeof value === 'number') {
    return BigInt.asUintN(64, BigInt(Math.trunc(value)));
  }
  if (typeof value === 'boolean') return value ? 1n : 0n;
  if (value === undefined || value === null) return 0n;
  return BigInt.asUintN(64, BigInt(resolveAddress(value as never)));
}

/**
 * Adapts any `nhook`-style `InterceptHookManager` into the detour-style
 * `HookManager<DetourHook>` contract — the exact inverse of
 * `DetourInterceptManager`.
 *
 * When a hit arrives on `inner.serve()`, this adapter reads `args`, calls the
 * configured native/shellcode `detour` via `callAccessor` (defaulting to
 * `hook.memory`), and resumes the thread with the detour's return value.
 */
export class InterceptDetourManager<
  TInner extends Native.Hook = Native.Hook,
  THit extends Native.HookPoolResult<TInner> = Native.HookPoolResult<TInner>,
> extends Native.HookManager<InterceptDetourHook<TInner>> {
  public readonly inner: Native.InterceptHookManager<TInner, THit>;
  private readonly callAccessor?: ICallableMemoryAccessor;
  private readonly byInner = new Map<TInner, InterceptDetourHook<TInner>>();
  private servePromise: Promise<void> | null = null;
  private closed = false;

  constructor(
    inner: Native.InterceptHookManager<TInner, THit>,
    options: InterceptDetourOptions = {},
  ) {
    super(inner.pid);
    this.inner = inner;
    this.callAccessor = options.callAccessor;
  }

  public async create(
    memory: IMemoryAccessor,
    target: Native.HookTarget,
  ): Promise<InterceptDetourHook<TInner>> {
    const innerHook = await this.inner.create(memory, target);
    const wrapper = new InterceptDetourHook(this, memory, target, innerHook);
    this.byInner.set(innerHook, wrapper);
    this.register(wrapper);
    return wrapper;
  }

  public async enable(
    memory: IMemoryAccessor,
    hook: InterceptDetourHook<TInner>,
    detour?: Native.HookDetour,
  ): Promise<void> {
    if (this.closed) {
      throw new Error('InterceptDetourManager is closed');
    }
    if (!detour) {
      throw new Error(
        `No detour provided when enabling hook at 0x${hook.address.toString(16)}`,
      );
    }

    const callable = (this.callAccessor ?? memory) as ICallableMemoryAccessor;
    if (typeof callable.call !== 'function') {
      throw new TypeError(
        'InterceptDetourManager requires a callable memory accessor (or options.callAccessor)',
      );
    }

    const resolvedDetour = await this.resolveDetour(
      memory,
      hook.target,
      detour,
    );
    hook.detour = resolvedDetour;

    this.ensureServeLoop();
    await this.inner.enable(memory, hook.inner);
    hook.enabled = true;
  }

  public async disable(
    memory: IMemoryAccessor,
    hook: InterceptDetourHook<TInner>,
  ): Promise<void> {
    if (!hook.enabled) return;
    await this.inner.disable(memory, hook.inner);
    hook.enabled = false;
  }

  public async destroy(
    memory: IMemoryAccessor,
    hook: InterceptDetourHook<TInner>,
  ): Promise<void> {
    if (!this.hooks.has(hook.address)) return;
    if (hook.enabled) await this.disable(memory, hook);
    await this.inner.destroy(memory, hook.inner);
    this.byInner.delete(hook.inner);
    this.forget(hook.address);
  }

  /** Destroys all hooks and stops forwarding hits. */
  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.destroyAll();
    const closable = this.inner as { close?: () => Promise<void> };
    if (typeof closable.close === 'function') {
      await closable.close();
    }
    if (this.servePromise) {
      await this.servePromise;
      this.servePromise = null;
    }
  }

  private async resolveDetour(
    memory: IMemoryAccessor,
    target: Native.HookTarget,
    detour: Native.HookDetour,
  ): Promise<CFunction> {
    const sc = detour as Partial<CMachineCode>;
    const detourAddr =
      typeof sc.shouldCloneForAccessor === 'function' &&
      typeof sc.machineCode === 'function' &&
      sc.shouldCloneForAccessor(memory)
        ? BigInt(await memory.machineCode(detour as CMachineCode))
        : BigInt(resolveAddress(detour));

    const args: CTypeOrString[] = Array.isArray(target.args)
      ? [...target.args]
      : [];
    const returns: CTypeOrString = target.returns ?? 'ptr';
    return createCFunction(
      detourAddr,
      [returns, args],
      () => {
        throw new Error('Detour function must only execute in target process');
      },
      `intercept_detour_0x${detourAddr.toString(16)}`,
    );
  }

  private ensureServeLoop(): void {
    if (this.servePromise) return;
    this.servePromise = this.inner
      .serve(async (hit) => {
        const wrapper = this.byInner.get(hit.hook);
        if (!wrapper || !wrapper.enabled || !wrapper.detour) {
          const origArgs = await this.inner.getOriginalArgs(hit);
          const orig = await this.inner.callOriginal(hit, ...origArgs);
          await this.inner.resume(hit, orig);
          return;
        }
        const args = await this.inner.getOriginalArgs(hit);
        const callable = (this.callAccessor ??
          wrapper.memory) as ICallableMemoryAccessor;
        const result = await callable.call(wrapper.detour, ...args);
        await this.inner.resume(hit, toRawUint64(result));
      })
      .catch(() => {
        // expected when inner manager closes
      });
  }
}
