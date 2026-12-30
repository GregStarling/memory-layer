interface TenantCacheLimits {
  perTenant: number;
  total: number;
}

/**
 * Keeps the most recently used values within two limits. Past the total, the tenant that holds
 * the most gives up its oldest, so a busy tenant pushes out its own values and not those of a
 * small one. Among equals it is the tenant idle for longest.
 */
export class TenantCache<T> {
  private readonly tenants = new Map<string, Map<string, T>>();
  private count = 0;

  constructor(
    private readonly limits: TenantCacheLimits,
    private readonly onEvict: (value: T) => void = () => undefined,
  ) {}

  get(tenantId: string, key: string): T | undefined {
    const value = this.tenants.get(tenantId)?.get(key);
    if (value !== undefined) this.set(tenantId, key, value);
    return value;
  }

  set(tenantId: string, key: string, value: T): void {
    this.delete(tenantId, key);
    const entries = this.tenants.get(tenantId) ?? new Map<string, T>();
    this.tenants.delete(tenantId);
    this.tenants.set(tenantId, entries);
    entries.set(key, value);
    this.count += 1;
    if (entries.size > this.limits.perTenant) this.evictOldest(tenantId);
    else if (this.count > this.limits.total) this.evictOldest(this.largestTenant());
  }

  delete(tenantId: string, key: string): void {
    const entries = this.tenants.get(tenantId);
    if (!entries?.delete(key)) return;
    this.count -= 1;
    if (entries.size === 0) this.tenants.delete(tenantId);
  }

  /** The tenant's entries, least recently used first. */
  entries(tenantId: string): [string, T][] {
    return [...(this.tenants.get(tenantId) ?? [])];
  }

  /** How many values are kept, for one tenant or for all. */
  size(tenantId?: string): number {
    return tenantId === undefined ? this.count : (this.tenants.get(tenantId)?.size ?? 0);
  }

  /** The values of every tenant. */
  values(): T[] {
    return [...this.tenants.values()].flatMap((entries) => [...entries.values()]);
  }

  clear(): void {
    this.tenants.clear();
    this.count = 0;
  }

  private largestTenant(): string {
    let largest = '';
    for (const tenantId of this.tenants.keys()) {
      if (this.size(tenantId) > this.size(largest)) largest = tenantId;
    }
    return largest;
  }

  private evictOldest(tenantId: string): void {
    const [key, value] = this.tenants.get(tenantId)!.entries().next().value!;
    this.delete(tenantId, key);
    this.onEvict(value);
  }
}
