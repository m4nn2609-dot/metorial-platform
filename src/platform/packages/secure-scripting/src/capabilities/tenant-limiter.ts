import { ScriptFault } from '../common/faults';

let tenantWindowMs = 60_000;
let maxTenantWindows = 2_048;

type TenantWindow = { opened: number; count: number };

export type TenantLease = (() => void) & { detach: () => void };

export class TenantLimiter {
  private readonly pending = new Map<string, number>();
  private readonly windows = new Map<string, TenantWindow>();
  private pendingCount = 0;

  constructor(
    private readonly maxPending: number,
    private readonly maxPendingPerTenant: number,
    private readonly maxCallsPerTenant: number
  ) {}

  reserve(tenantId: string, now: number): TenantLease {
    let tenantPending = this.pending.get(tenantId) ?? 0;
    if (this.pendingCount >= this.maxPending || tenantPending >= this.maxPendingPerTenant) {
      throw new ScriptFault('external_limit', 'Capability concurrency limit exceeded');
    }

    let window = this.windows.get(tenantId);

    if (window && now - window.opened >= tenantWindowMs) {
      this.windows.delete(tenantId);
      window = undefined;
    }

    if (!window) {
      for (let [id, entry] of this.windows) {
        if (now - entry.opened < tenantWindowMs) break;

        this.windows.delete(id);
      }

      // Windows are inserted in opening order. Failing closed here would let a set of tenants lock everyone else out.
      if (this.windows.size >= maxTenantWindows) {
        let oldest = this.windows.keys().next().value;
        if (oldest !== undefined) this.windows.delete(oldest);
      }

      window = { opened: now, count: 0 };
      this.windows.set(tenantId, window);
    }

    if (window.count >= this.maxCallsPerTenant)
      throw new ScriptFault('external_limit', 'Tenant capability rate exceeded');

    window.count++;
    this.pendingCount++;
    this.pending.set(tenantId, tenantPending + 1);

    let detached = false;
    let released = false;
    let detach = () => {
      if (detached) return;

      detached = true;
      this.pendingCount--;
    };

    return Object.assign(
      () => {
        if (released) return;

        released = true;
        detach();
        let remaining = (this.pending.get(tenantId) ?? 1) - 1;

        if (remaining === 0) this.pending.delete(tenantId);
        else this.pending.set(tenantId, remaining);
      },
      { detach }
    );
  }
}
