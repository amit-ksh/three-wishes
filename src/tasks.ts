// Tasks. Each goes on in one machine. It can be tried three ways: the running machine is forked, an agent goes on in
// each fork, and one is kept. Before every message the machine is forked too, and that fork sleeps: a point to go back to.
import { randomBytes, randomUUID } from "node:crypto";
import { AT, machineSays, plan, work } from "./agent.ts";
import { AiProblem, type Ai } from "./ai.ts";
import type { Config } from "./config.ts";
import type { Db, Entry, Lane, Task } from "./db.ts";
import { HttpError } from "./http.ts";
import { MachineGone, type Machines } from "./machines.ts";

const DAY = 86_400_000;
/** Points to go back to */
const MOST_SAVED = 4;
/** Days after which a task that nobody touched goes */
const KEPT_DAYS = 30;
const LONGEST_TURN = 30 * 60_000;

export interface FileIn {
  name: string;
  content: Buffer;
}
export interface Message {
  text: string;
  files: FileIn[];
  three: boolean;
}

export function createTasks(db: Db, machines: Machines, limits: Pick<Config, "perVisitor" | "perDay" | "atOnce">, awake: () => void = () => {}) {
  /** What is being done, by task: one thing at a time each */
  const busy = new Map<string, AbortController>();
  const jobs = new Set<Promise<void>>();
  /** The turns that run, by lane, to stop one by itself */
  const turns = new Map<string, AbortController>();
  /** Goes up with every change, so that a page asks for what is new alone */
  const revisions = new Map<string, number>();
  const changed = (task: string) => void revisions.set(task, (revisions.get(task) ?? Date.now()) + 1);

  const told = (error: unknown) => {
    if (error instanceof AiProblem) return error.message;
    console.error(error);
    if (error instanceof MachineGone) return "The machine of this task is gone";
    return "Something went wrong on our side. Try again in a minute";
  };
  const letGo = (machine: string) => machines.remove(machine).catch((error) => console.error(`a machine is left: ${machine}`, error));

  function lane(task: string, machine: string, values: Partial<Lane>): Lane {
    const made = { id: randomBytes(18).toString("base64url"), task, machine, name: "", idea: "", state: "working" as const, log: [], shown: "", ...values };
    db.addLane(made);
    changed(task);
    return db.lane(made.id)!;
  }

  /** One turn of the agent in one lane, to its end */
  async function turn(one: Lane, ai: Ai, all: AbortSignal, extra?: string) {
    const own = new AbortController();
    turns.set(one.id, own);
    const signal = AbortSignal.any([all, own.signal, AbortSignal.timeout(LONGEST_TURN)]);
    const save = () => {
      db.setLane({ log: one.log }, one.id);
      changed(one.task);
    };
    // The page it shows may change with every step, and it is asked for again when this does.
    const shown = (title: string) => db.setLane({ shown: title }, one.id);
    try {
      await work({ machines, machine: one.machine, ai, extra, log: one.log, signal, told: save, shown });
      db.setLane({ state: "ready" }, one.id);
    } catch (error) {
      const text = own.signal.aborted || all.aborted ? "Stopped" : signal.aborted ? "Stopped: this took longer than half an hour" : told(error);
      one.log.push({ kind: "note", text, at: Date.now() });
      db.setLane({ state: signal.aborted ? "ready" : "failed" }, one.id);
    } finally {
      turns.delete(one.id);
      save();
    }
  }

  async function bring(machine: string, files: FileIn[]): Promise<string[]> {
    const names: string[] = [];
    for (const { name, content } of files) {
      const safe = name.replace(/[^\p{L}\p{N}._ -]/gu, "_").replace(/^\.+/, "").slice(-120) || "file";
      await machineSays(machines, machine, "PUT", `file?path=${encodeURIComponent(safe)}`, content);
      names.push(safe);
    }
    return names;
  }

  /** The current lane as it is now, asleep, to come back to */
  async function save(from: Lane) {
    const [machine] = await machines.fork(from.machine, 1);
    lane(from.task, machine, { state: "saved", log: from.log, shown: from.shown });
    await machines.sleep(machine).catch(() => {});
    await prune(from.task);
  }
  async function prune(task: string) {
    const saved = db.lanesOf(task).filter((one) => one.state === "saved");
    for (const old of saved.slice(0, Math.max(0, saved.length - MOST_SAVED))) {
      db.removeLane(old.id);
      await letGo(old.machine);
    }
  }

  async function go(task: string, message: Message, ai: Ai, signal: AbortSignal) {
    let current = db.lane(db.task(task)!.current ?? "");
    const fresh = !current;
    if (!current) {
      current = lane(task, await machines.create(), {});
      db.setTask(task, { current: current.id });
    }
    const names = message.files.map((one) => one.name).join(", ");
    const said: Entry = { kind: "user", text: message.text + (names ? `\n\n(Files put into /work: ${names})` : ""), at: Date.now() };
    if (!fresh && !message.three) await save(current);
    await bring(current.machine, message.files);
    signal.throwIfAborted();

    if (!message.three) {
      current.log.push(said);
      db.setLane({ log: current.log, state: "working" }, current.id);
      return turn(current, ai, signal);
    }

    const ways = await plan(ai, current.log, message.text, signal);
    const began = performance.now();
    const forks = await machines.fork(current.machine, 3);
    const note: Entry = { kind: "note", text: `The running machine was forked into three in ${Math.round(performance.now() - began)} ms`, at: Date.now() };
    const lanes = forks.map((machine, index) => lane(task, machine, { ...ways[index], log: [...current.log, said, ...(machines.real ? [note] : [])], shown: current.shown }));
    // The one before stays behind, as the point to go back to.
    if (fresh) {
      db.setTask(task, { current: null });
      db.removeLane(current.id);
      await letGo(current.machine);
    } else {
      // Lanes are in the order of their time, and as a point to go back to this one is the newest.
      db.setLane({ state: "saved", created: Date.now() }, current.id);
      await machines.sleep(current.machine).catch(() => {});
    }
    db.setTask(task, { status: "choose" });
    changed(task);
    await Promise.all(
      lanes.map((one, index) =>
        turn(one, ai, signal, `Three agents work on this task side by side, each in a copy of the same machine, and the person keeps one result. You are number ${index + 1}, and your way is "${one.name}": ${one.idea}\nFulfil the whole task in this way. End with "show", so that the three can be compared.`),
      ),
    );
  }

  function start(task: string, job: (signal: AbortSignal) => Promise<void>) {
    const control = new AbortController();
    busy.set(task, control);
    awake();
    // A turn may take longer than one lease.
    const again = setInterval(awake, 5 * 60_000);
    const running = job(control.signal)
      .catch((error) => {
        const current = db.lane(db.task(task)?.current ?? "");
        if (current?.state === "working") db.setLane({ state: "ready" }, current.id);
        if (db.task(task)) db.setTask(task, { error: control.signal.aborted ? "Stopped before the agent began" : told(error) });
      })
      .finally(() => {
        clearInterval(again);
        busy.delete(task);
        jobs.delete(running);
        if (db.task(task)?.status === "working") db.setTask(task, { status: "idle" });
        changed(task);
      });
    jobs.add(running);
  }

  function pay(who: string[], cost: number) {
    if (busy.size >= limits.atOnce) throw new HttpError(429, "Many tasks are being worked on right now. Try again in a minute");
    const since = Date.now() - DAY;
    if (db.spentSince(since, "all") + cost > limits.perDay) throw new HttpError(429, "Today's work is used up for everybody. Come back tomorrow");
    if (who.some((one) => db.spentSince(since, one) + cost > limits.perVisitor)) throw new HttpError(429, `This is more than the ${limits.perVisitor} messages you have a day. One tried three ways counts as three`);
    for (const one of [...who, "all"]) for (let count = 0; count < cost; count++) db.spend(one);
  }

  const free = (task: Task) => {
    if (busy.has(task.id)) throw new HttpError(409, "The agent is still at work. Stop it first, or wait");
  };

  return {
    settled: async () => {
      while (jobs.size) await Promise.all(jobs);
    },

    make(owner: string, who: string[], message: Message, ai: Ai): string {
      pay(who, message.three ? 3 : 1);
      const id = randomUUID();
      db.addTask({ id, owner, title: message.text.replace(/\s+/g, " ").slice(0, 70) });
      changed(id);
      start(id, (signal) => go(id, message, ai, signal));
      return id;
    },

    say(task: Task, who: string[], message: Message, ai: Ai) {
      free(task);
      if (task.status === "choose") throw new HttpError(409, "Keep one of the three first");
      pay(who, message.three ? 3 : 1);
      db.setTask(task.id, { status: "working", error: "", touched: Date.now() });
      changed(task.id);
      start(task.id, (signal) => go(task.id, message, ai, signal));
    },

    /** Stops the agent, or with a lane that one of three */
    stop(task: Task, one?: string) {
      if (one) turns.get(db.lane(one)?.task === task.id ? one : "")?.abort();
      else busy.get(task.id)?.abort();
    },

    async keep(task: Task, id: string) {
      const lanes = db.lanesOf(task.id).filter((one) => one.state !== "saved");
      const kept = lanes.find((one) => one.id === id);
      if (task.status !== "choose" || !kept || kept.state === "working") throw new HttpError(409, "This one cannot be kept yet");
      db.setLane({ state: "ready", name: "", idea: "" }, id);
      db.setTask(task.id, { status: "idle", current: id, touched: Date.now() });
      const others = lanes.filter((one) => one.id !== id);
      for (const other of others) turns.get(other.id)?.abort();
      for (const other of others) db.removeLane(other.id);
      changed(task.id);
      await Promise.all(others.map((other) => letGo(other.machine)));
      await prune(task.id);
    },

    async back(task: Task, id: string) {
      free(task);
      const lanes = db.lanesOf(task.id);
      const at = lanes.findIndex((one) => one.id === id && one.state === "saved");
      if (at < 0) throw new HttpError(409, "There is no such point to go back to");
      db.setLane({ state: "ready" }, id);
      db.setTask(task.id, { status: "idle", current: id, error: "", touched: Date.now() });
      // What came after it goes. A task that is tried three ways has three of them.
      const gone = lanes.filter((one, index) => index > at || (one.state !== "saved" && one.id !== id));
      for (const one of gone) db.removeLane(one.id);
      changed(task.id);
      await Promise.all(gone.map((one) => letGo(one.machine)));
    },

    async remove(task: Task) {
      busy.get(task.id)?.abort();
      const lanes = db.lanesOf(task.id);
      db.removeTask(task.id);
      revisions.delete(task.id);
      await Promise.all(lanes.map((one) => letGo(one.machine)));
    },

    revision: (task: Task) => revisions.get(task.id) ?? 0,

    view(task: Task) {
      const lanes = db.lanesOf(task.id);
      const shown = task.current ? lanes.filter((one) => one.id === task.current && one.state !== "saved") : [];
      const lately = shown.length && task.status !== "choose" ? shown : lanes.filter((one) => one.state !== "saved");
      const cut = (value: unknown) => (typeof value === "string" && value.length > 6_000 ? `${value.slice(0, 6_000)}\n… (more)` : value);
      return {
        id: task.id,
        title: task.title,
        status: task.status,
        error: task.error,
        working: busy.has(task.id),
        saved: lanes.filter((one) => one.state === "saved").map((one) => ({ id: one.id, messages: one.log.filter((entry) => entry.kind === "user").length })),
        lanes: lately.map(({ id, name, idea, state, log, shown }) => ({
          id, name, idea, state, shown, url: shown ? `/a/${id}/` : null,
          log: log.map((entry) => (entry.kind === "tool" ? { ...entry, output: cut(entry.output), input: Object.fromEntries(Object.entries(entry.input).map(([key, value]) => [key, cut(value)])) } : entry)),
        })),
      };
    },

    files: (one: Lane) => machineSays(machines, one.machine, "GET", "files"),
    file: (one: Lane, path: string) => machines.request(one.machine, "GET", `${AT}file?path=${encodeURIComponent(path)}`),

    /** Turns that a restart cut off are told of. What was done until then is still in the machine. */
    recover() {
      for (const task of db.unfinished()) {
        for (const one of db.lanesOf(task.id)) {
          if (one.state !== "working") continue;
          one.log.push({ kind: "note", text: "The server restarted while the agent worked. Tell it to go on", at: Date.now() });
          db.setLane({ state: "ready", log: one.log }, one.id);
        }
        if (task.status === "working") db.setTask(task.id, { status: "idle", ...(task.current ? {} : { error: "The server restarted before the agent began. Start again" }) });
      }
    },

    async sweep() {
      db.forgetSpent(Date.now() - 2 * DAY);
      for (const task of db.quietSince(Date.now() - KEPT_DAYS * DAY)) if (!busy.has(task.id)) await this.remove(task);
    },
  };
}
export type Tasks = ReturnType<typeof createTasks>;
