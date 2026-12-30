import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Said } from "./ai.ts";

export type TaskStatus = "working" | "choose" | "idle";
/** `saved` is a point to go back to */
export type LaneState = "working" | "ready" | "failed" | "saved";
export type Entry = (Said & { at?: number; ms?: number }) | { kind: "note"; text: string; at?: number };

export interface Task {
  id: string;
  owner: string;
  title: string;
  status: TaskStatus;
  /** The lane that goes on */
  current: string | null;
  error: string;
  created: number;
  touched: number;
}

/** A machine, and what was said and done in it. Three at a time when a task is tried three ways. */
export interface Lane {
  /** Also the secret address of what it shows */
  id: string;
  task: string;
  machine: string;
  name: string;
  idea: string;
  state: LaneState;
  log: Entry[];
  /** The title of what is shown, once something is */
  shown: string;
  created: number;
}

export function openDb(dir: string) {
  if (dir !== ":memory:") mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(dir === ":memory:" ? dir : path.join(dir, "workspace.db"));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS task (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL,
      current TEXT, error TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL, touched INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS task_owner ON task (owner, touched);
    CREATE TABLE IF NOT EXISTS lane (
      id TEXT PRIMARY KEY, task TEXT NOT NULL REFERENCES task (id) ON DELETE CASCADE, machine TEXT NOT NULL,
      name TEXT NOT NULL, idea TEXT NOT NULL, state TEXT NOT NULL, log TEXT NOT NULL, shown TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS lane_task ON lane (task, created);
    CREATE TABLE IF NOT EXISTS spent (who TEXT NOT NULL, at INTEGER NOT NULL) STRICT;
    CREATE INDEX IF NOT EXISTS spent_at ON spent (at);
    CREATE TABLE IF NOT EXISTS box (owner TEXT PRIMARY KEY, tokens TEXT NOT NULL, name TEXT NOT NULL DEFAULT '') STRICT;
  `);
  const set = (table: "task" | "lane", id: string, values: Record<string, string | number | null>) => {
    const keys = Object.keys(values);
    db.prepare(`UPDATE ${table} SET ${keys.map((key) => `${key} = ?`).join(", ")} WHERE id = ?`).run(...Object.values(values), id);
  };
  const lane = (row: unknown): Lane => ({ ...(row as Lane), log: JSON.parse((row as { log: string }).log) });
  return {
    close: () => db.close(),
    task: (id: string) => db.prepare("SELECT * FROM task WHERE id = ?").get(id) as unknown as Task | undefined,
    tasksOf: (owner: string) => db.prepare("SELECT * FROM task WHERE owner = ? ORDER BY touched DESC").all(owner) as unknown as Task[],
    unfinished: () => db.prepare("SELECT * FROM task WHERE status = 'working' OR id IN (SELECT task FROM lane WHERE state = 'working')").all() as unknown as Task[],
    quietSince: (time: number) => db.prepare("SELECT * FROM task WHERE touched < ?").all(time) as unknown as Task[],
    addTask: (task: Pick<Task, "id" | "owner" | "title">) =>
      void db.prepare("INSERT INTO task (id, owner, title, status, created, touched) VALUES (?, ?, ?, 'working', ?, ?)").run(task.id, task.owner, task.title, Date.now(), Date.now()),
    setTask: (id: string, values: Partial<Omit<Task, "id">>) => set("task", id, values),
    /** When a visitor signs in, what they made before comes along */
    move: (from: string, to: string) => {
      db.prepare("UPDATE task SET owner = ? WHERE owner = ?").run(to, from);
      db.prepare("UPDATE OR IGNORE box SET owner = ? WHERE owner = ?").run(to, from);
    },
    box: (owner: string) => db.prepare("SELECT tokens, name FROM box WHERE owner = ?").get(owner) as { tokens: string; name: string } | undefined,
    setBox: (owner: string, { tokens, name }: { tokens?: string; name?: string }) =>
      void db.prepare("INSERT INTO box (owner, tokens, name) VALUES (?1, coalesce(?2, ''), coalesce(?3, '')) ON CONFLICT (owner) DO UPDATE SET tokens = coalesce(?2, tokens), name = coalesce(?3, name)").run(owner, tokens ?? null, name ?? null),
    removeBox: (owner: string) => void db.prepare("DELETE FROM box WHERE owner = ?").run(owner),
    removeTask: (id: string) => void db.prepare("DELETE FROM task WHERE id = ?").run(id),
    lane: (id: string) => {
      const row = db.prepare("SELECT * FROM lane WHERE id = ?").get(id);
      return row ? lane(row) : undefined;
    },
    lanesOf: (task: string) => db.prepare("SELECT * FROM lane WHERE task = ? ORDER BY created, rowid").all(task).map(lane),
    addLane: (one: Omit<Lane, "created">) =>
      void db
        .prepare("INSERT INTO lane (id, task, machine, name, idea, state, log, shown, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(one.id, one.task, one.machine, one.name, one.idea, one.state, JSON.stringify(one.log), one.shown, Date.now()),
    setLane: ({ log, ...values }: Partial<Omit<Lane, "id">>, id: string) => set("lane", id, { ...values, ...(log ? { log: JSON.stringify(log) } : {}) }),
    removeLane: (id: string) => void db.prepare("DELETE FROM lane WHERE id = ?").run(id),
    spend: (who: string) => void db.prepare("INSERT INTO spent (who, at) VALUES (?, ?)").run(who, Date.now()),
    spentSince: (time: number, who: string) => db.prepare("SELECT count(*) AS n FROM spent WHERE at > ? AND who = ?").get(time, who)!.n as number,
    forgetSpent: (before: number) => void db.prepare("DELETE FROM spent WHERE at < ?").run(before),
  };
}
export type Db = ReturnType<typeof openDb>;
