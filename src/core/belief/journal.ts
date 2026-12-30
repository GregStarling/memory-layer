/** Told how to take back a change to rows that are held in memory. */
export type Note = (takeBack: () => void) => void;

/** Sets an entry so that it can be taken back. */
export function put<K, V>(rows: Map<K, V>, key: K, value: V, note?: Note): void {
  const before = rows.get(key);
  note?.(() => (before === undefined ? rows.delete(key) : rows.set(key, before)));
  rows.set(key, value);
}

/** How to take back what a program did to rows that are held in memory. */
export class Journal {
  private readonly undo: Array<() => void> = [];

  note: Note = (takeBack) => {
    this.undo.push(takeBack);
  };

  takeBack(): void {
    while (this.undo.length > 0) this.undo.pop()!();
  }

  /** Keeps all that the work did or, when it throws, nothing. */
  async keep<T>(work: () => T | Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      this.takeBack();
      throw error;
    } finally {
      this.undo.length = 0;
    }
  }
}
