import type { Ask } from "./ai.ts";

const RULES = `You write one small web app as a single HTML file.

What it runs on:
- One complete document with its CSS and JavaScript inline. Plain JavaScript in ordinary <script> tags, no modules.
- Nothing from any other address: no CDN, web font, remote image, analytics or API. The network is closed. Draw with CSS, inline SVG, canvas or emoji.
- Saving: "store" is already there. "await store.load()" gives the saved JSON document, and "await store.save(document)" replaces it whole. localStorage, sessionStorage, cookies and IndexedDB are blocked and throw. Save after every change a person makes, and never on load.
- It is shown in a frame about 380 pixels wide at first, and full screen later. It has to work at both, by touch and by mouse.
- Forms have to call preventDefault. Links that open other pages do not work.

What makes it good:
- It does the job it was asked for completely, with the obvious things a person expects: add, edit, remove, tick off, totals, an empty state.
- The first screen is the useful one. No landing page, sign-in, or lorem ipsum.
- Real labels on inputs and buttons, enough contrast, visible focus, buttons at least 40 pixels high.
- A look that fits the subject, chosen on purpose. Not a default purple gradient.
- The words are in the language the wish was written in.
- It is short: under 350 lines in all. The person is waiting for it. Plain code that does the job well, without decoration that costs length.`;

export interface Plan {
  title: string;
  emoji: string;
  data: unknown;
  ways: { name: string; idea: string }[];
}

const text = { type: "string" };
const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["title", "emoji", "data_json", "ways"],
  properties: {
    title: text,
    emoji: text,
    data_json: text,
    ways: { type: "array", items: { type: "object", additionalProperties: false, required: ["name", "idea"], properties: { name: text, idea: text } } },
  },
};

export function planAsk(wish: string): Ask {
  return {
    system: `You plan a small web app that somebody wishes for. Three versions of it will be built side by side from the same starting data, and the person keeps one.

Answer with JSON only:
- "title": what the app is called, at most 4 words
- "emoji": one emoji for it
- "data_json": the starting document that all three versions load and save, as a string of JSON. An object with clear key names. Fill it with what the person told you and a few realistic entries that suit the wish, so that nothing opens empty. Under 3000 characters.
- "ways": exactly 3 versions, each with "name" (1 to 3 words) and "idea" (one or two sentences: how a person uses it and how it looks)

The three have to differ in how the job is done, not in colour: another main view, another way to put things in, another thing brought to the front. Each has to do the whole job alone.`,
    prompt: `The wish:\n${wish}`,
    schema: SCHEMA,
  };
}

/** Models that are not held to a schema put words or a fence around their JSON. */
export function readPlan(answer: string): Plan {
  const from = answer.indexOf("{");
  const plan = JSON.parse(answer.slice(from, answer.lastIndexOf("}") + 1));
  const data = typeof plan.data_json === "string" ? JSON.parse(plan.data_json) : (plan.data_json ?? plan.data);
  const short = (value: unknown, most: number) => {
    if (typeof value !== "string" || !value.trim()) throw new Error("a text is missing");
    return value.trim().slice(0, most);
  };
  if (!data || typeof data !== "object") throw new Error("the data is missing");
  if (!Array.isArray(plan.ways) || plan.ways.length < 3) throw new Error("there are not three versions");
  return {
    title: short(plan.title, 60),
    emoji: short(plan.emoji, 16),
    data,
    ways: plan.ways.slice(0, 3).map((way: { name: unknown; idea: unknown }) => ({ name: short(way.name, 40), idea: short(way.idea, 400) })),
  };
}

const FENCE = "Answer with the whole HTML document and nothing else, from <!doctype html> to </html>.";

const EDITS = `Answer with edits to the file and nothing else, as many as it takes, each in this form:
<<<<<<< FIND
lines copied exactly from the file, enough of them to be found in one place only
=======
the lines that take their place
>>>>>>> END
Keep each edit small. Edits are made in order. Only where most of the file changes, answer with the whole new HTML document instead.`;

export function buildAsk(wish: string, plan: Plan, way: Plan["ways"][number]): Ask {
  return {
    system: `${RULES}\n\n${FENCE}`,
    prompt: `The wish:\n${wish}\n\nThe app: ${plan.title} ${plan.emoji}\nThis version: ${way.name}. ${way.idea}\n\nWhat store.load() gives on the first visit:\n${JSON.stringify(plan.data)}`,
  };
}

export function repairAsk(html: string, problems: string[]): Ask {
  return {
    system: `${RULES}\n\nThe app below was opened and its buttons were pressed, and these problems came up. Find the cause of each and mend it. Change nothing else.\n\n${EDITS}`,
    prompt: `Problems:\n${problems.map((problem) => `- ${problem}`).join("\n")}\n\nThe app:\n${html}`,
  };
}

export function changeAsk(html: string, data: string, change: string): Ask {
  const most = 6_000;
  const shown = data.length > most ? `${data.slice(0, most)}\n(cut off here: the whole document is longer)` : data;
  return {
    system: `${RULES}\n\nA person uses the app below and asks for a change. Make it, and leave the rest as it is. Their saved data stays: the new version has to load the document as it is now, also where the change adds to it.\n\n${EDITS}`,
    prompt: `The change:\n${change}\n\nWhat store.load() gives now:\n${shown}\n\nThe app:\n${html}`,
  };
}

export function readPage(answer: string): string {
  const from = answer.search(/<!doctype html|<html[\s>]/i);
  const to = answer.toLowerCase().lastIndexOf("</html>");
  if (from < 0 || to < from) throw new Error("The AI did not answer with a whole page");
  return answer.slice(from, to + 7);
}

/** The page with an answer's edits made, or the whole page the answer brought instead */
export function readEdits(html: string, answer: string): string {
  const edits = [...answer.replaceAll("\r\n", "\n").matchAll(/^<{7} FIND\n([\s\S]*?)\n={7}\n([\s\S]*?)\n?^>{7} END/gm)];
  if (!edits.length) return readPage(answer);
  let page = html.replaceAll("\r\n", "\n");
  for (const [, find, put] of edits) {
    const at = page.indexOf(find);
    if (!find.trim() || at < 0) throw new Error("an edit names lines that are not in the page");
    if (page.indexOf(find, at + 1) >= 0) throw new Error("an edit names lines that are in the page twice");
    page = page.slice(0, at) + put + page.slice(at + find.length);
  }
  return readPage(page);
}
