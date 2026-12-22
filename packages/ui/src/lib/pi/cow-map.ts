/**
 * Copy-on-write map. `fork()` shares the parent chain and writes only to a
 * new overlay so a token delta does not clone every historical entry.
 * Chains flatten after `COW_MAP_MAX_DEPTH` forks so lookups stay bounded.
 */
const COW_MAP_MAX_DEPTH = 24;

export class CowMap<V> implements Iterable<[string, V]> {
  private constructor(
    private readonly parent: CowMap<V> | null,
    private readonly overlay: Map<string, V>,
    readonly depth: number,
  ) {}

  static empty<V>(): CowMap<V> {
    return new CowMap<V>(null, new Map(), 0);
  }

  static from<V>(entries: Iterable<readonly [string, V]>): CowMap<V> {
    return new CowMap<V>(null, new Map(entries), 0);
  }

  get(id: string): V | undefined {
    if (this.overlay.has(id)) return this.overlay.get(id);
    return this.parent?.get(id);
  }

  has(id: string): boolean {
    return this.overlay.has(id) || (this.parent?.has(id) ?? false);
  }

  set(id: string, value: V): this {
    this.overlay.set(id, value);
    return this;
  }

  /** Snapshot-private child. Parent overlays stay frozen. */
  fork(): CowMap<V> {
    if (this.depth >= COW_MAP_MAX_DEPTH) return this.compact().fork();
    return new CowMap<V>(this, new Map(), this.depth + 1);
  }

  private compact(): CowMap<V> {
    return this.parent ? new CowMap<V>(null, this.collect(new Map()), 0) : this;
  }

  get size(): number {
    return this.compact().overlay.size;
  }

  values(): IterableIterator<V> {
    return this.compact().overlay.values();
  }

  [Symbol.iterator](): IterableIterator<[string, V]> {
    return this.compact().overlay.entries();
  }

  private collect(into: Map<string, V>): Map<string, V> {
    this.parent?.collect(into);
    for (const [id, value] of this.overlay) into.set(id, value);
    return into;
  }
}
