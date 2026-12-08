import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

export interface AppDatabase {
  db: DatabaseSync;
  transaction<T>(fn: () => T): T;
  ping(): { connected: boolean; latencyMs: number };
  close(): void;
}
export function createDatabase(dbPath: string): AppDatabase {
  if (dbPath !== ":memory:") mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    if (dbPath !== ":memory:") db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    db.exec("CREATE TABLE IF NOT EXISTS _schema_migrations(name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
    const dir = fileURLToPath(new URL("./migrations/", import.meta.url));
    for (const name of readdirSync(dir).filter(name => name.endsWith(".sql")).sort()) {
      db.exec("BEGIN IMMEDIATE");
      try {
        if (!db.prepare("SELECT name FROM _schema_migrations WHERE name = ?").get(name)) {
          db.exec(readFileSync(path.join(dir, name), "utf8"));
          db.prepare("INSERT INTO _schema_migrations(name, applied_at) VALUES (?, ?)").run(name, new Date().toISOString());
        }
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
    }
  } catch (error) { db.close(); throw error; }
  let sequence = 0;
  return {
    db,
    transaction<T>(fn: () => T): T {
      const savepoint = `txn_${++sequence}`;
      db.exec(`SAVEPOINT ${savepoint}`);
      try { const result = fn(); db.exec(`RELEASE SAVEPOINT ${savepoint}`); return result; }
      catch (error) { db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}`); throw error; }
    },
    ping() {
      const start = performance.now();
      try { db.prepare("SELECT 1").get(); return { connected: true, latencyMs: performance.now() - start }; }
      catch { return { connected: false, latencyMs: performance.now() - start }; }
    },
    close() { db.close(); },
  };
}
