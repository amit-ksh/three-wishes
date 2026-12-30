import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type WishStatus = "granting" | "choose" | "kept" | "changing" | "failed";
export type VariantStatus = "waiting" | "building" | "checking" | "fixing" | "ready" | "failed";

export interface Wish {
  id: string;
  owner: string;
  text: string;
  status: WishStatus;
  title: string;
  emoji: string;
  error: string;
  /** What was done, and how long it took */
  steps: string;
  current: string | null;
  created: number;
}

export interface Variant {
  /** Also its secret address */
  id: string;
  wish: string;
  machine: string;
  name: string;
  idea: string;
  html: string;
  status: VariantStatus;
  note: string;
  /** The version this one was changed from */
  parent: string | null;
  repaired: number;
  created: number;
}

export function openDb(dir: string) {
  if (dir !== ":memory:") mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(dir === ":memory:" ? dir : path.join(dir, "wishes.db"));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS wish (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '', emoji TEXT NOT NULL DEFAULT '', error TEXT NOT NULL DEFAULT '',
      steps TEXT NOT NULL DEFAULT '[]', current TEXT, created INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS wish_owner ON wish (owner, created);
    CREATE TABLE IF NOT EXISTS variant (
      id TEXT PRIMARY KEY, wish TEXT NOT NULL REFERENCES wish (id) ON DELETE CASCADE, machine TEXT NOT NULL,
      name TEXT NOT NULL, idea TEXT NOT NULL, html TEXT NOT NULL DEFAULT '', status TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '', parent TEXT, repaired INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS variant_wish ON variant (wish, created);
    -- Counted by itself, so that removing a wish gives none back.
    CREATE TABLE IF NOT EXISTS spent (who TEXT NOT NULL, at INTEGER NOT NULL) STRICT;
    CREATE INDEX IF NOT EXISTS spent_at ON spent (at);
  `);
  const set = (table: "wish" | "variant", id: string, values: Record<string, string | number | null>) => {
    const keys = Object.keys(values);
    db.prepare(`UPDATE ${table} SET ${keys.map((key) => `${key} = ?`).join(", ")} WHERE id = ?`).run(...Object.values(values), id);
  };
  return {
    close: () => db.close(),
    wish: (id: string) => db.prepare("SELECT * FROM wish WHERE id = ?").get(id) as unknown as Wish | undefined,
    wishesOf: (owner: string) => db.prepare("SELECT * FROM wish WHERE owner = ? ORDER BY created DESC").all(owner) as unknown as Wish[],
    unfinished: () => db.prepare("SELECT * FROM wish WHERE status IN ('granting', 'changing')").all() as unknown as Wish[],
    /** Versions that something was being done to */
    halfway: () => db.prepare("SELECT * FROM variant WHERE status NOT IN ('ready', 'failed')").all() as unknown as Variant[],
    /** Wishes nobody chose from, or that failed, since before a time */
    leftBefore: (time: number) => db.prepare("SELECT * FROM wish WHERE status IN ('choose', 'failed') AND created < ?").all(time) as unknown as Wish[],
    addWish: (wish: Pick<Wish, "id" | "owner" | "text">) =>
      void db.prepare("INSERT INTO wish (id, owner, text, status, created) VALUES (?, ?, ?, 'granting', ?)").run(wish.id, wish.owner, wish.text, Date.now()),
    setWish: (id: string, values: Partial<Omit<Wish, "id">>) => set("wish", id, values),
    removeWish: (id: string) => void db.prepare("DELETE FROM wish WHERE id = ?").run(id),
    variant: (id: string) => db.prepare("SELECT * FROM variant WHERE id = ?").get(id) as unknown as Variant | undefined,
    variantsOf: (wish: string) => db.prepare("SELECT * FROM variant WHERE wish = ? ORDER BY created, rowid").all(wish) as unknown as Variant[],
    addVariant: (variant: Pick<Variant, "id" | "wish" | "machine" | "name" | "idea" | "status" | "parent">) =>
      void db
        .prepare("INSERT INTO variant (id, wish, machine, name, idea, status, parent, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(variant.id, variant.wish, variant.machine, variant.name, variant.idea, variant.status, variant.parent, Date.now()),
    setVariant: (id: string, values: Partial<Omit<Variant, "id">>) => set("variant", id, values),
    removeVariant: (id: string) => void db.prepare("DELETE FROM variant WHERE id = ?").run(id),
    spend: (who: string) => void db.prepare("INSERT INTO spent (who, at) VALUES (?, ?)").run(who, Date.now()),
    spentSince: (time: number, who?: string) =>
      (who === undefined
        ? db.prepare("SELECT count(*) AS n FROM spent WHERE at > ?").get(time)
        : db.prepare("SELECT count(*) AS n FROM spent WHERE at > ? AND who = ?").get(time, who))!.n as number,
    forgetSpent: (before: number) => void db.prepare("DELETE FROM spent WHERE at < ?").run(before),
  };
}
export type Db = ReturnType<typeof openDb>;
