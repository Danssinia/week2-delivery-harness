/**
 * Lasting memory: one local SQLite file (spec, Modules 9; grill Q5). It is how the harness knows
 * what it has already done, so nothing happens twice, even after a restart.
 *
 * Two kinds of record:
 * - **first answers** (`once`): "save the first answer for this key, return it next time".
 *   Keyed by (kind of key, key): `message_id`, `order_id`, `request_id`, and later webhook-ids,
 *   event ids and idempotency keys. Write-once: a stored answer is never replaced.
 * - **records** (`get` / `put`): small state that changes, such as an order's state or the live
 *   policy version.
 *
 * Uses Node's built-in `node:sqlite` (no extra dependency). The file is in .gitignore (`*.sqlite`).
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type KeyKind = "message_id" | "order_id" | "request_id" | (string & {});

export interface Memory {
  /**
   * Runs `work` the first time a key is seen and stores what it returns; later calls with the
   * same key get the stored answer back and `work` is not run. Calls that arrive while the first
   * is still running wait for it and get the same answer. If `work` throws, nothing is stored.
   * `keep` can refuse to store an answer (it is still returned), so the next call tries again.
   */
  once<T>(kind: KeyKind, key: string, work: () => Promise<T>, keep?: (answer: T) => boolean): Promise<OnceResult<T>>;
  /** The stored first answer, if any. */
  firstAnswer<T>(kind: KeyKind, key: string): T | undefined;
  get<T>(kind: string, key: string): T | undefined;
  put(kind: string, key: string, value: unknown): void;
  close(): void;
}

export interface OnceResult<T> {
  answer: T;
  /** True when the answer came from memory (or from a call already running), not from new work. */
  repeat: boolean;
}

/** Opens (or creates) the memory file. Pass ":memory:" for a throwaway store in tests. */
export function openMemory(path: string): Memory {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS first_answers (
      kind TEXT NOT NULL,
      key TEXT NOT NULL,
      answer TEXT NOT NULL,
      saved_at TEXT NOT NULL,
      PRIMARY KEY (kind, key)
    );
    CREATE TABLE IF NOT EXISTS records (
      kind TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (kind, key)
    );
  `);

  const selectAnswer = db.prepare("SELECT answer FROM first_answers WHERE kind = ? AND key = ?");
  // INSERT OR IGNORE: the first answer wins, even if two writers race.
  const insertAnswer = db.prepare(
    "INSERT OR IGNORE INTO first_answers (kind, key, answer, saved_at) VALUES (?, ?, ?, ?)",
  );
  const selectRecord = db.prepare("SELECT value FROM records WHERE kind = ? AND key = ?");
  const upsertRecord = db.prepare(
    `INSERT INTO records (kind, key, value, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (kind, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  );

  const running = new Map<string, Promise<unknown>>();
  const id = (kind: string, key: string) => `${kind}\u0000${key}`;

  const firstAnswer = <T>(kind: string, key: string): T | undefined => {
    const row = selectAnswer.get(kind, key) as { answer: string } | undefined;
    return row ? (JSON.parse(row.answer) as T) : undefined;
  };

  return {
    async once<T>(kind: string, key: string, work: () => Promise<T>, keep: (a: T) => boolean = () => true) {
      const stored = firstAnswer<T>(kind, key);
      if (stored !== undefined) return { answer: stored, repeat: true };

      const inFlight = running.get(id(kind, key)) as Promise<T> | undefined;
      if (inFlight) return { answer: await inFlight, repeat: true };

      const p = (async () => {
        const answer = await work();
        if (keep(answer)) insertAnswer.run(kind, key, JSON.stringify(answer), new Date().toISOString());
        return answer;
      })();
      running.set(id(kind, key), p);
      try {
        return { answer: await p, repeat: false };
      } finally {
        running.delete(id(kind, key));
      }
    },
    firstAnswer,
    get<T>(kind: string, key: string) {
      const row = selectRecord.get(kind, key) as { value: string } | undefined;
      return row ? (JSON.parse(row.value) as T) : undefined;
    },
    put(kind, key, value) {
      upsertRecord.run(kind, key, JSON.stringify(value), new Date().toISOString());
    },
    close() {
      db.close();
    },
  };
}
