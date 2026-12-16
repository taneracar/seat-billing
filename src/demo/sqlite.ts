import sqlite3InitModule, { type Database, type Sqlite3Static } from "@sqlite.org/sqlite-wasm";

// Stands in for node:sqlite in the demo build (aliased in vite.config.ts). It covers only the calls
// src/store/store.ts makes, on the official SQLite WebAssembly build, so the same SQL runs.

let sqlite3: Sqlite3Static | null = null;

/** WebAssembly loads asynchronously; call this once before opening a database. */
export async function loadSqlite() {
  sqlite3 ??= await sqlite3InitModule();
}

type Value = string | number | null;

export class DatabaseSync {
  private readonly db: Database;

  constructor(path: string) {
    if (!sqlite3) throw new Error("Call loadSqlite() first");
    this.db = new sqlite3.oo1.DB(path);
  }

  exec(sql: string) {
    this.db.exec(sql);
  }

  prepare(sql: string) {
    const all = (...params: Value[]): Record<string, unknown>[] =>
      this.db.exec({ sql, bind: params.length ? params : undefined, rowMode: "object", returnValue: "resultRows" });
    return {
      all,
      get: (...params: Value[]): Record<string, unknown> | undefined => all(...params)[0],
      run: (...params: Value[]) => void all(...params),
    };
  }
}
