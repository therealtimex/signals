/** Puts numbers that are linked, also through others, into one group. */
export class Linked {
  private readonly parent: Int32Array;

  constructor(count: number, from?: Linked) {
    this.parent = from ? Int32Array.from({ length: count }, (_, at) => from.rootOf(at)) : Int32Array.from({ length: count }, (_, at) => at);
  }

  rootOf(at: number): number {
    let root = at;
    while (this.parent[root] !== root) root = this.parent[root]!;
    for (let cursor = at; cursor !== root; ) {
      const next = this.parent[cursor]!;
      this.parent[cursor] = root;
      cursor = next;
    }
    return root;
  }

  /** The group of `a` goes into the one of `b`. */
  link(a: number, b: number): void {
    this.parent[this.rootOf(a)] = this.rootOf(b);
  }
}
