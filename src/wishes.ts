// The agent: it plans a wish, sets up one machine, forks it into three, builds another version in each, tries each
// one in its machine and mends what broke. A change is a fork too, so the version before is still there.
import { randomBytes, randomUUID } from "node:crypto";
import { AiProblem, type Ai, type Ask } from "./ai.ts";
import type { Config } from "./config.ts";
import type { Db, Variant, Wish } from "./db.ts";
import { HttpError } from "./http.ts";
import { MachineGone, type Machines } from "./machines.ts";
import { buildAsk, changeAsk, planAsk, readEdits, readPage, readPlan, repairAsk } from "./prompts.ts";

const DAY = 86_400_000;
const MOST_REPAIRS = 2;
/** Versions kept to go back to */
const MOST_BACK = 3;

export interface Step {
  text: string;
  ms?: number;
}

export function createWishes(db: Db, machines: Machines, limits: Pick<Config, "perVisitor" | "perDay" | "atOnce">, awake: () => void = () => {}) {
  /** Wishes that something is being done for. One thing at a time each. */
  const busy = new Set<string>();
  const jobs = new Set<Promise<void>>();
  /** Called when a version is chosen while others are still being built */
  const chosen = new Map<string, () => void>();

  function step(wish: string, text: string, began?: number) {
    const now = db.wish(wish);
    if (!now) return;
    const steps: Step[] = JSON.parse(now.steps);
    steps.push({ text, ...(began === undefined ? {} : { ms: Math.round(performance.now() - began) }) });
    db.setWish(wish, { steps: JSON.stringify(steps) });
  }

  const told = (error: unknown) => {
    if (error instanceof AiProblem) return error.message;
    console.error(error);
    if (error instanceof MachineGone) return "The machine this app ran on is gone";
    return "Something went wrong on our side. Try again in a minute";
  };

  const letGo = async (machine: string) => machines.remove(machine).catch((error) => console.error(`a machine is left: ${machine}`, error));

  /** Asks once more when the answer cannot be used: another try often can. */
  async function read<T>(ai: Ai, ask: Ask, reader: (answer: string) => T): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const answer = await ai(ask);
      try {
        return reader(answer);
      } catch (error) {
        console.error(`an answer could not be read: ${(error as Error).message}`);
        if (attempt) throw new AiProblem("The AI's answer could not be used. Try again, or connect another model");
      }
    }
  }

  async function put(machine: string, path: string, body: string) {
    const answer = await machines.request(machine, "PUT", path, body);
    if (answer.status !== 200) throw new Error(`${path}: ${answer.status} ${answer.body.slice(0, 200)}`);
  }

  async function problemsOf(machine: string): Promise<string[]> {
    const answer = await machines.request(machine, "POST", "/_check", "");
    if (answer.status !== 200) throw new Error(`/_check: ${answer.status} ${answer.body.slice(0, 200)}`);
    return JSON.parse(answer.body).problems;
  }

  /** Puts a page in its machine, tries it there, and has it mended for as long as that helps. */
  async function finish(variant: Pick<Variant, "id" | "machine">, html: string, ai: Ai) {
    let repairs = 0;
    for (;;) {
      await put(variant.machine, "/_page", html);
      db.setVariant(variant.id, { html, status: "checking" });
      const problems = await problemsOf(variant.machine);
      if (!problems.length) {
        const note = repairs ? "The agent found a fault while testing this one, and mended it" : "";
        return db.setVariant(variant.id, { status: "ready", note });
      }
      if (repairs === MOST_REPAIRS) {
        return db.setVariant(variant.id, { status: "ready", note: `This one still has a fault: ${problems[0]}`.slice(0, 300) });
      }
      repairs++;
      db.setVariant(variant.id, { status: "fixing" });
      const broken = html;
      html = await read(ai, repairAsk(broken, problems), (answer) => readEdits(broken, answer));
    }
  }

  function newVariant(wish: string, machine: string, name: string, idea: string, parent: string | null = null): Variant {
    const id = randomBytes(18).toString("base64url");
    db.addVariant({ id, wish, machine, name, idea, status: "building", parent });
    return db.variant(id)!;
  }

  async function grant(wish: Wish, ai: Ai) {
    let first: string | undefined;
    try {
      // The machine starts while the AI thinks.
      const began = performance.now();
      const starting = machines.create().then((id) => {
        first = id;
        step(wish.id, "Started a machine", began);
      });
      const thinking = read(ai, planAsk(wish.text), readPlan).then((plan) => {
        db.setWish(wish.id, { title: plan.title, emoji: plan.emoji });
        step(wish.id, `Planned three versions: ${plan.ways.map((way) => way.name).join(", ")}`, began);
        return plan;
      });
      // Both to their end, so that a machine that starts late is not forgotten.
      const [started, planned] = await Promise.allSettled([starting, thinking]);
      if (started.status === "rejected") throw started.reason;
      if (planned.status === "rejected") throw planned.reason;
      const plan = planned.value;

      await put(first!, "/api/data", JSON.stringify(plan.data));
      const forking = performance.now();
      const forks = await machines.fork(first!, 3);
      step(wish.id, "Forked it into three while it ran", forking);
      const variants = forks.map((machine, index) => newVariant(wish.id, machine, plan.ways[index].name, plan.ways[index].idea));

      const building = performance.now();
      const early = new Promise<void>((resolve) => chosen.set(wish.id, resolve));
      const all = Promise.allSettled(
        variants.map(async (variant, index) => {
          try {
            const html = await read(ai, buildAsk(wish.text, plan, plan.ways[index]), readPage);
            if (!db.variant(variant.id)) return;
            await finish(variant, html, ai);
            if (!db.variant(variant.id)) return;
            step(wish.id, `Built and tested "${variant.name}"`, building);
            // Nobody has to wait for the slowest.
            if (db.wish(wish.id)?.status === "granting") db.setWish(wish.id, { status: "choose" });
          } catch (error) {
            // Another one was chosen meanwhile, and this one's machine is gone.
            if (!db.variant(variant.id)) return;
            db.setVariant(variant.id, { status: "failed", note: told(error) });
            await letGo(variant.machine);
            throw error;
          }
        }),
      );
      const ends = await Promise.race([all, early]);
      if (!ends) return;
      const failed = ends.find((end) => end.status === "rejected");
      if (failed && ends.every((end) => end.status === "rejected")) throw failed.reason;
    } catch (error) {
      db.setWish(wish.id, { status: "failed", error: told(error) });
    } finally {
      chosen.delete(wish.id);
      if (first) await letGo(first);
    }
  }

  async function change(wish: Wish, current: Variant, text: string, ai: Ai) {
    let made: Variant | undefined;
    try {
      const data = await machines.request(current.machine, "GET", "/api/data");
      if (data.status !== 200) throw new Error(`the data: ${data.status}`);
      const html = await read(ai, changeAsk(current.html, data.body, text), (answer) => readEdits(current.html, answer));
      // Forked only now, so that what was saved while the AI wrote comes along.
      const forking = performance.now();
      const [machine] = await machines.fork(current.machine, 1);
      step(wish.id, "Forked your app, with its data", forking);
      made = newVariant(wish.id, machine, current.name, text.slice(0, 400), current.id);
      await finish(made, html, ai);
      db.setWish(wish.id, { status: "kept", current: made.id, error: "" });
      await machines.sleep(current.machine).catch(() => {});
      await prune(wish.id);
    } catch (error) {
      if (made) {
        await letGo(made.machine);
        db.removeVariant(made.id);
      }
      db.setWish(wish.id, { status: "kept", error: told(error) });
    }
  }

  function back(wish: string): Variant[] {
    const all = new Map(db.variantsOf(wish).map((variant) => [variant.id, variant]));
    const chain: Variant[] = [];
    for (let at = all.get(db.wish(wish)?.current ?? ""); at; at = all.get(at.parent ?? "")) chain.push(at);
    return chain;
  }

  async function prune(wish: string) {
    for (const old of back(wish).slice(MOST_BACK + 1)) {
      await letGo(old.machine);
      db.removeVariant(old.id);
    }
  }

  function start(wish: string, job: () => Promise<void>) {
    busy.add(wish);
    awake();
    const running = job()
      .catch((error) => console.error(error))
      .finally(() => {
        busy.delete(wish);
        jobs.delete(running);
      });
    jobs.add(running);
  }

  function idle(wish: Wish) {
    if (busy.has(wish.id)) throw new HttpError(409, "The agent is still at work on this one");
    if (busy.size >= limits.atOnce) throw new HttpError(429, "Many wishes are being granted right now. Try again in a minute");
  }

  function pay(who: string[]) {
    const since = Date.now() - DAY;
    if (db.spentSince(since, "all") >= limits.perDay) throw new HttpError(429, "All of today's wishes are used up. Come back tomorrow");
    if (who.some((one) => db.spentSince(since, one) >= limits.perVisitor)) throw new HttpError(429, `You have used your ${limits.perVisitor} wishes and changes for today`);
    for (const one of [...who, "all"]) db.spend(one);
  }

  return {
    /** Resolves once nothing is being done */
    settled: async () => {
      while (jobs.size) await Promise.all(jobs);
    },

    make(owner: string, who: string[], text: string, ai: Ai): string {
      const wish = { id: randomUUID(), owner, text };
      idle(wish as Wish);
      pay(who);
      db.addWish(wish);
      start(wish.id, () => grant(db.wish(wish.id)!, ai));
      return wish.id;
    },

    async pick(wish: Wish, id: string) {
      const variants = db.variantsOf(wish.id);
      const picked = variants.find((variant) => variant.id === id);
      if (wish.status !== "choose" || picked?.status !== "ready") throw new HttpError(409, "This one cannot be chosen");
      if (busy.has(wish.id) && !chosen.has(wish.id)) throw new HttpError(409, "The agent is still at work on this one");
      db.setWish(wish.id, { status: "kept", current: id });
      const others = variants.filter((variant) => variant.id !== id);
      for (const other of others) db.removeVariant(other.id);
      chosen.get(wish.id)?.();
      await Promise.all(others.map((other) => letGo(other.machine)));
    },

    change(wish: Wish, who: string[], text: string, ai: Ai) {
      idle(wish);
      const current = db.variant(wish.current ?? "");
      if (wish.status !== "kept" || !current) throw new HttpError(409, "Choose a version first");
      pay(who);
      db.setWish(wish.id, { status: "changing", error: "", steps: "[]" });
      start(wish.id, () => change(wish, current, text, ai));
    },

    async undo(wish: Wish) {
      idle(wish);
      const [current, before] = back(wish.id);
      if (wish.status !== "kept" || !before) throw new HttpError(409, "There is no earlier version");
      db.setWish(wish.id, { current: before.id, error: "" });
      db.removeVariant(current.id);
      await letGo(current.machine);
    },

    /** A page broke in the browser, where the agent's own test did not see it. Mended once by itself. */
    broken(wish: Wish, id: string, message: string, ai: Ai): boolean {
      const variant = db.variant(id);
      if (!variant || variant.wish !== wish.id || variant.status !== "ready" || variant.repaired) return false;
      if (busy.has(wish.id) || busy.size >= limits.atOnce) return false;
      db.setVariant(id, { status: "fixing", repaired: 1 });
      start(wish.id, async () => {
        try {
          const html = await read(ai, repairAsk(variant.html, [`In the browser: ${message}`]), (answer) => readEdits(variant.html, answer));
          await finish(variant, html, ai);
        } catch (error) {
          db.setVariant(id, { status: "ready", note: told(error) });
        }
      });
      return true;
    },

    async remove(wish: Wish) {
      if (busy.has(wish.id)) throw new HttpError(409, "The agent is still at work on this one");
      const variants = db.variantsOf(wish.id);
      db.removeWish(wish.id);
      await Promise.all(variants.map((variant) => letGo(variant.machine)));
    },

    view(wish: Wish) {
      const shown = wish.current ? db.variantsOf(wish.id).filter((variant) => variant.id === wish.current) : db.variantsOf(wish.id);
      return {
        id: wish.id,
        text: wish.text,
        status: wish.status,
        title: wish.title,
        emoji: wish.emoji,
        error: wish.error,
        steps: JSON.parse(wish.steps) as Step[],
        canUndo: back(wish.id).length > 1,
        variants: shown.map(({ id, name, idea, status, note, html }) => ({ id, name, idea, status, note, url: html && status !== "failed" ? `/a/${id}/` : null })),
      };
    },

    /** Work that a restart cut off cannot be taken up again. */
    async recover() {
      for (const wish of db.unfinished()) {
        const error = "The server restarted while the agent worked. Try again";
        if (wish.status === "changing") {
          const kept = new Set(back(wish.id).map((variant) => variant.id));
          for (const loose of db.variantsOf(wish.id).filter((variant) => !kept.has(variant.id))) {
            await letGo(loose.machine);
            db.removeVariant(loose.id);
          }
          db.setWish(wish.id, { status: "kept", error });
        } else {
          for (const variant of db.variantsOf(wish.id)) await letGo(variant.machine);
          db.setWish(wish.id, { status: "failed", error });
        }
      }
      for (const variant of db.halfway()) {
        // One that was only being mended is still there as it was.
        if (db.wish(variant.wish)?.current === variant.id || variant.repaired) db.setVariant(variant.id, { status: "ready" });
        else db.setVariant(variant.id, { status: "failed", note: "The server restarted while the agent worked" });
      }
    },

    /** What nobody chose from is let go of after a day. */
    async sweep() {
      db.forgetSpent(Date.now() - 2 * DAY);
      for (const wish of db.leftBefore(Date.now() - DAY)) {
        if (busy.has(wish.id)) continue;
        const variants = db.variantsOf(wish.id);
        db.removeWish(wish.id);
        for (const variant of variants) await letGo(variant.machine);
      }
    },
  };
}
export type Wishes = ReturnType<typeof createWishes>;
