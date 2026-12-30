import { icon } from "/icons.js";

const $ = (id) => document.getElementById(id);
const main = $("main");
let me;
let timer;
/** Counts up with every page, so that an answer for one that was left is dropped */
let visit = 0;

const some = (children) => children.flat(3).filter((child) => child !== null && child !== undefined && child !== false && child !== "");
const fill = (node, ...children) => (node.replaceChildren(...some(children)), node);
function el(tag, props = {}, ...children) {
  const made = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined) continue;
    if (key.startsWith("on")) made.addEventListener(key.slice(2), value);
    else if (key in made) made[key] = value;
    else made.setAttribute(key, value);
  }
  made.append(...some(children));
  return made;
}

/** An icon and a word, as a button has them */
const label = (node, name, text) => fill(node, icon(name), text);
/** The shape of what is on its way */
const bones = (...kinds) => kinds.map((kind) => el("span", { className: `bone ${kind}` }));

async function api(method, path, body) {
  let answer;
  try {
    answer = await fetch(`/api/${path}`, { method, headers: method === "GET" ? {} : { "content-type": "application/json" }, body: method === "GET" ? undefined : JSON.stringify(body ?? {}) });
  } catch {
    throw new Error("The server could not be reached. Check your connection and try again");
  }
  const value = await answer.json().catch(() => ({}));
  if (!answer.ok) throw Object.assign(new Error(value.error ?? "Something went wrong"), { status: answer.status });
  return value;
}

async function whoAmI() {
  me = await api("GET", "me");
  label($("ai-button"), "spark", me.ai ? `AI: ${me.ai.model}` : me.host ? "AI: included" : "Connect your AI");
  $("stand-in").hidden = me.real;
  $("box-button").hidden = !me.box;
  label($("box-button"), "box", me.box?.name ? `Box: ${me.box.name}` : "Connect Box");
  $("who").hidden = !me.person;
  $("who-name").textContent = me.person ?? "";
  $("find").hidden = !me.memory || me.tasks.length < 2;
  rail();
  gate();
}
/** Tasks that were searched for, in place of all */
let found;
function rail() {
  const now = location.hash.slice(2);
  fill($("tasks"), (found ?? me.tasks).map((task) => el("li", {}, el("a", { href: `#/${task.id}`, title: task.title, "aria-current": task.id === now ? "page" : undefined }, task.title))));
}
const shut = () => Boolean(me.code || me.signIn);
const ready = () => !me.code && !me.signIn && Boolean(me.ai || me.host);

/** Runs what a button does once at a time, and says beside it when that fails */
const doing = (button, error, job) => async (event) => {
  event?.preventDefault();
  error.textContent = "";
  button.disabled = true;
  try {
    await job();
  } catch (problem) {
    error.textContent = problem.message;
    if ([401, 402, 403].includes(problem.status)) await whoAmI().then(() => shut() || ready() || openAi(), () => {});
  } finally {
    button.disabled = false;
  }
};

/** Where a message is written: its text, its files, and whether to try it three ways */
function composer({ button, placeholder, draft, send }) {
  let files = [];
  let box = [];
  const text = el("textarea", { rows: 1, maxLength: 20000, placeholder, value: sessionStorage.getItem(draft) ?? "", "aria-label": placeholder, oninput: () => sessionStorage.setItem(draft, text.value) });
  const error = el("p", { className: "error", role: "alert" });
  const attached = el("span", { className: "attached soft" });
  const pick = el("input", { type: "file", multiple: true, hidden: true, onchange: () => add(pick.files) });
  const three = el("input", { type: "checkbox" });
  const submit = el("button", { className: "main push" }, icon("send"), button);
  async function add(more) {
    error.textContent = "";
    const added = [...more];
    if ([...files, ...added].reduce((sum, file) => sum + file.size, 0) > 10_000_000) return void (error.textContent = "Files can have 10 MB together");
    files.push(...added);
    draw();
    pick.value = "";
  }
  const draw = () => fill(attached, files.length + box.length > 0 && [[...files.map((file) => file.name), ...box.map((one) => `${one.name} (Box)`)].join(", "), " ", el("button", { type: "button", className: "small", onclick: () => { files = []; box = []; draw(); } }, "Remove")]);
  const fromBox = el("button", { type: "button", className: "quiet", onclick: () => pickFromBox((picked) => { box = [...box.filter((one) => !picked.some((other) => other.id === one.id)), ...picked]; draw(); }) }, icon("box"), "From Box");
  const speak = speaker(error, (said) => { text.value = `${text.value.trim()} ${said}`.trim(); sessionStorage.setItem(draft, text.value); text.focus(); });
  const base64 = (file) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(",") + 1));
    reader.onerror = () => reject(new Error(`${file.name} could not be read`));
    reader.readAsDataURL(file);
  });
  const go = doing(submit, error, async () => {
    if (!text.value.trim()) return text.focus();
    if (!ready()) return openAi(go);
    await send({ text: text.value, three: three.checked, box, files: await Promise.all(files.map(async (file) => ({ name: file.name, base64: await base64(file) }))) });
    text.value = "";
    sessionStorage.removeItem(draft);
    three.checked = false;
    files = [];
    box = [];
    draw();
  });
  text.addEventListener("keydown", (event) => event.key === "Enter" && !event.shiftKey && !event.isComposing && matchMedia("(pointer: fine)").matches && go(event));
  const root = el("form", { className: "composer", onsubmit: go, ondragover: (event) => event.preventDefault(), ondrop: (event) => { event.preventDefault(); add(event.dataTransfer.files); } },
    text, attached,
    el("div", { className: "row" }, el("button", { type: "button", className: "quiet", onclick: () => pick.click() }, icon("clip"), "Add files"), pick, me.box && fromBox, me.voice && speak,
      el("label", { className: "three", title: "Three agents go about it in three ways, each on a copy of the machine. You keep one." }, three, "Try 3 ways"), submit));
  return { root, error, text, submit, set: (value) => { text.value = value; sessionStorage.setItem(draft, value); text.focus(); } };
}

/** A button that writes down what is said */
function speaker(error, heard) {
  const button = el("button", { type: "button", className: "quiet" }, icon("mic"), "Speak");
  let recorder;
  let clock;
  const begin = async () => {
    error.textContent = "";
    if (!ready()) return openAi(() => void begin());
    let sound;
    try {
      sound = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      error.textContent = "The microphone could not be used. Allow it for this site in your browser, or type";
      return;
    }
    const parts = [];
    recorder = new MediaRecorder(sound, { audioBitsPerSecond: 32_000 });
    recorder.ondataavailable = (event) => parts.push(event.data);
    recorder.onstop = doing(button, error, async () => {
      clearInterval(clock);
      for (const track of sound.getTracks()) track.stop();
      const { mimeType } = recorder;
      recorder = undefined;
      button.classList.remove("live");
      label(button, "pen", "Writing it down…");
      try {
        const base64 = await new Promise((resolve) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(",") + 1)); reader.readAsDataURL(new Blob(parts, { type: mimeType })); });
        const { text } = await api("POST", "listen", { base64, type: mimeType });
        if (!text) throw new Error("Nothing was heard. Speak a little louder, or type");
        heard(text);
      } finally {
        label(button, "mic", "Speak");
      }
    });
    let seconds = 0;
    const tell = () => label(button, "stop", `Stop, ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`);
    clock = setInterval(() => { seconds++; tell(); if (seconds >= 120 || !button.isConnected) recorder?.stop(); }, 1000);
    recorder.start();
    button.classList.add("live");
    tell();
  };
  button.addEventListener("click", () => (recorder ? recorder.stop() : begin()));
  return button;
}

// Home

const STARTS = [
  ["window", "Make an app", "Build an app to split bills with my three flatmates, in rupees"],
  ["book", "Research", "Compare the cheapest ways to host a small Postgres database, with prices and links"],
  ["phone", "Test a site", "Test https://example.com on a phone and a desktop screen. Report what is broken or confusing"],
  ["chart", "Work through data", "Look through the spreadsheet I added, find what stands out, and show it in charts"],
  ["wrench", "Fix code", "Clone a public GitHub repository, run its tests, and explain what fails: "],
  ["pen", "Write", "Write a two-page guide to moving to Bengaluru, with a checklist for the first week"],
];

function home() {
  const box = composer({
    button: "Start", placeholder: "What should be done?", draft: "new",
    send: async (message) => { const { id } = await api("POST", "tasks", message); location.hash = `#/${id}`; },
  });
  fill(main, el("div", { className: "home" },
    el("h1", {}, "What should be done?"),
    el("p", { className: "lead" }, "You get an agent with a computer of its own. It builds, researches, tests and writes, and shows you the result."),
    box.root, box.error,
    el("div", { className: "starts" }, STARTS.map(([picture, name, text]) => el("button", { type: "button", onclick: () => box.set(text) }, el("strong", {}, icon(picture), name), el("span", { className: "soft" }, text))))));
}

// What the agent writes, as text and never as HTML

function inline(text) {
  const parts = [];
  let from = 0;
  for (const found of text.matchAll(/`([^`]+)`|\*\*([^*]+)\*\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>)"']+[^\s<>)"'.,:;!?])/g)) {
    parts.push(text.slice(from, found.index));
    const [all, code, bold, name, link, plain] = found;
    parts.push(code ? el("code", {}, code) : bold ? el("strong", {}, bold) : el("a", { href: link ?? plain, target: "_blank", rel: "noreferrer" }, name ?? plain));
    from = found.index + all.length;
  }
  return [...parts, text.slice(from)];
}
function markdown(text) {
  const blocks = [];
  for (const [index, piece] of text.split(/^```.*$/m).entries()) {
    if (index % 2) { blocks.push(el("pre", {}, piece.replace(/^\n|\n$/g, ""))); continue; }
    for (const block of piece.split(/\n{2,}/)) {
      let list;
      let lines = [];
      const flush = () => { if (lines.length) blocks.push(el("p", {}, lines.flatMap((line, at) => [at > 0 && el("br"), ...inline(line)]))); lines = []; };
      for (const line of block.split("\n")) {
        const item = /^\s*(?:([-*•])|\d+[.)])\s+(.*)/.exec(line);
        const title = /^#{1,6}\s+(.*)/.exec(line);
        if (item) { flush(); if (!list) blocks.push((list = el(item[1] ? "ul" : "ol"))); list.append(el("li", {}, inline(item[2]))); }
        else if (title) { flush(); list = undefined; blocks.push(el("h3", {}, inline(title[1]))); }
        else if (line.trim()) { list = undefined; lines.push(line); }
      }
      flush();
    }
  }
  return el("div", { className: "text" }, blocks);
}

const time = (ms) => (ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`);
const STEPS = {
  run: (input) => [input.about || "Runs a command", `$ ${input.command}`],
  read_file: (input) => [`Reads ${input.path}`],
  write_file: (input) => [`Writes ${input.path}`, input.content],
  edit_file: (input) => [`Changes ${input.path}`, `- ${input.find}\n+ ${input.put}`],
  show: (input) => [`Shows ${input.title}`],
  transcribe: (input) => [`Listens to ${input.path}`],
  save_to_box: (input) => [`Saves ${input.path} to Box`],
  recall: (input) => [`Looks for earlier tasks: ${input.about}`],
  bring_files: () => ["Copies the files of an earlier task"],
  web_search: (input) => [`Searches the web: ${input.query}`],
};
const SIGNS = { run: "run", read_file: "eye", write_file: "pen", edit_file: "pen", show: "window", transcribe: "mic", save_to_box: "box", recall: "clock", bring_files: "folder", web_search: "globe" };
function entry(one) {
  if (one.kind === "user") return el("div", { className: "said" }, one.text);
  if (one.kind === "say") return markdown(one.text);
  if (one.kind === "note") return el("p", { className: "note" }, one.text);
  const [name, detail] = (STEPS[one.name] ?? (() => [one.name]))(one.input ?? {});
  const running = one.ms === -1;
  const inside = [detail, !["write_file", "edit_file", "show"].includes(one.name) || !one.ok ? one.output : ""].filter(Boolean).join("\n\n");
  return el("details", { className: `step${running ? " now" : one.ok ? "" : " bad"}` },
    el("summary", {}, icon(SIGNS[one.name] ?? "run"), name, running ? " …" : one.ms >= 1000 && [" ", el("span", { className: "took" }, time(one.ms))]), inside && el("pre", {}, inside));
}

/** Keeps the list as it is and changes what changed, so that what is opened stays open */
function drawLog(node, log, extra = () => null) {
  node.drawn ??= [];
  const low = node.scrollHeight - node.scrollTop - node.clientHeight < 80;
  log.forEach((one, index) => {
    const now = JSON.stringify([one, Boolean(extra(index))]);
    if (node.drawn[index]?.now === now) return;
    const wasOpen = node.drawn[index]?.node.querySelector?.("details")?.open;
    const made = el("div", { style: "display: contents" }, entry(one), extra(index));
    if (wasOpen && made.querySelector("details")) made.querySelector("details").open = true;
    if (node.drawn[index]) node.drawn[index].node.replaceWith(made);
    else node.append(made);
    node.drawn[index] = { now, node: made };
  });
  for (const old of node.drawn.splice(log.length)) old.node.remove();
  if (low) node.scrollTop = node.scrollHeight;
}

/** What an agent shows, with its shape until it is there */
function frame(lane) {
  const wait = el("div", { className: "arriving", role: "status", "aria-label": "Loading the result" }, bones("title", "line", "line", "block"));
  return [frameOf(lane, () => wait.remove()), wait];
}
const frameOf = (lane, onload) => el("iframe", { onload, src: lane.url, title: lane.shown, sandbox: "allow-scripts allow-forms allow-modals allow-downloads allow-popups allow-popups-to-escape-sandbox" });
/** Another one when the agent shows something, and when it is done: it may have changed what was shown */
const frameKey = (lane) => `${lane.id} ${lane.log.filter((one) => one.name === "show" && one.ok && one.ms >= 0).length} ${lane.state === "working"}`;

// A task in one machine

let page;

function onePage(task, look) {
  const [lane] = task.lanes;
  if (page?.kind !== "one" || page.task !== task.id) {
    const box = composer({ button: "Send", placeholder: "What next?", draft: task.id, send: async (message) => { await api("POST", `tasks/${task.id}/say`, message); await look(); } });
    const log = el("div", { className: "log", "aria-live": "off" });
    const stop = el("button", { type: "button", className: "quiet" }, icon("stop"), "Stop the agent");
    stop.addEventListener("click", doing(stop, box.error, async () => { await api("POST", `tasks/${task.id}/stop`); await look(); }));
    const state = el("span", { className: "soft", role: "status" });
    const view = el("div", { className: "frame" });
    const bar = el("div", { className: "bar" });
    const result = el("section", { className: "result", "aria-label": "Result" }, bar, view);
    const root = el("div", { className: "task" }, el("section", { className: "talk" }, log, el("div", { className: "foot" }, el("div", { className: "row" }, state, stop), box.error, box.root)), result);
    page = { kind: "one", task: task.id, root, log, box, stop, state, view, bar, result, tab: "result" };
    fill(main, root);
  }
  const { log, box, stop, state, view, bar, result } = page;
  let count = -1;
  const before = new Map();
  lane?.log.forEach((one, index) => one.kind === "user" && before.set(index, ++count));
  if (!lane?.log.length && task.working) {
    if (!log.querySelector(".starting")) fill(log, el("div", { className: "starting" }, bones("bubble", "line", "line", "line short")));
    log.drawn = [];
  } else log.querySelector(".starting")?.remove();
  drawLog(log, lane?.log ?? [], (index) => {
    const saved = before.has(index) && !task.working && task.saved.find((one) => one.messages === before.get(index));
    return saved && goBack(task, saved, look);
  });
  stop.hidden = !task.working;
  state.textContent = task.working ? (lane?.log.length ? "The agent is at work" : "Starting a machine…") : "";
  box.submit.disabled = task.working;
  if (task.error) box.error.textContent = task.error;

  const files = page.files ?? [];
  const has = Boolean(lane?.url || files.length);
  result.hidden = !has;
  page.root.classList.toggle("alone", !has);
  if (!lane) return;
  const done = `${lane.id} ${lane.log.length} ${task.working}`;
  if (page.listed !== done) {
    page.listed = done;
    api("GET", `tasks/${task.id}/files/${lane.id}`).then((found) => {
      if (page?.task !== task.id || page.kind !== "one") return;
      const same = JSON.stringify(found) === JSON.stringify(page.files);
      page.files = found;
      if (!same) { page.drawn = ""; onePage(task, look); }
    }, () => {});
  }
  if (!has) return;
  const tab = lane.url ? page.tab : "files";
  const key = tab === "files" ? `files ${JSON.stringify(files)}` : frameKey(lane);
  if (page.drawn === key) return;
  page.drawn = key;
  const turn = (name) => () => { page.tab = name; page.drawn = ""; onePage(task, look); };
  fill(bar,
    lane.url && el("button", { type: "button", "aria-pressed": String(tab === "result"), onclick: turn("result") }, icon("window"), lane.shown),
    el("button", { type: "button", "aria-pressed": String(tab === "files"), onclick: turn("files") }, icon("folder"), `Files (${files.length})`),
    lane.url && tab === "result" && [
      el("button", { type: "button", className: "push", onclick: () => { page.drawn = ""; onePage(task, look); }, "aria-label": "Reload", title: "Reload" }, icon("again")),
      el("a", { className: "button", href: lane.url, target: "_blank", rel: "noreferrer", title: "Anyone with this link can use what is shown" }, icon("open"), "Open"),
    ]);
  fill(view, tab === "result" ? frame(lane) : el("ul", { className: "files" }, files.map((file) => el("li", {}, me.box?.name && toBox(task, lane, file.path), el("a", { href: `/api/tasks/${task.id}/file/${lane.id}?path=${encodeURIComponent(file.path)}`, download: "" }, el("span", { className: "name" }, icon("file"), file.path), el("span", { className: "soft" }, file.size < 1000 ? `${file.size} B` : file.size < 1e6 ? `${(file.size / 1000).toFixed(1)} kB` : `${(file.size / 1e6).toFixed(1)} MB`))))));
}

function toBox(task, lane, path) {
  const error = el("span", { className: "error" });
  const button = el("button", { type: "button", className: "small" }, icon("upload"), "Save to Box");
  button.addEventListener("click", doing(button, error, async () => {
    const { url } = await api("POST", `tasks/${task.id}/box/${lane.id}`, { path });
    button.replaceWith(el("a", { className: "in-box", href: url, target: "_blank", rel: "noreferrer" }, icon("check"), "Saved. Open in Box"));
  }));
  return el("span", { className: "to-box" }, button, error);
}

function goBack(task, saved, look) {
  const error = el("span", { className: "error" });
  const button = el("button", { type: "button", className: "small", title: "The machine goes back too, with its files. What came after is deleted." }, icon("back"), "Go back to before this");
  let sure = false;
  button.addEventListener("click", doing(button, error, async () => {
    if (!sure) { sure = true; button.textContent = "Delete everything after this point?"; return; }
    await api("POST", `tasks/${task.id}/back`, { to: saved.id });
    page = undefined;
    await look();
  }));
  return el("div", { className: "before" }, button, error);
}

// A task tried three ways

function choose(task, look) {
  if (page?.kind !== "three" || page.task !== task.id) {
    const ask = task.lanes[0]?.log.findLast((one) => one.kind === "user")?.text ?? task.title;
    page = { kind: "three", task: task.id, doors: new Map(), row: el("div", { className: "doors" }) };
    const error = el("p", { className: "error", role: "alert" });
    const last = task.saved.at(-1);
    const back = el("button", { type: "button", className: "quiet" }, "Keep none, go back");
    back.addEventListener("click", doing(back, error, async () => {
      if (task.saved.length) await api("POST", `tasks/${task.id}/stop`);
      for (let tries = 0; ; tries++) {
        try { await api("POST", `tasks/${task.id}/back`, { to: last.id }); break; } catch (problem) { if (problem.status !== 409 || tries > 20) throw problem; await new Promise((resolve) => setTimeout(resolve, 300)); }
      }
      page = undefined;
      await look();
    }));
    fill(main, el("div", { className: "choose" }, el("div", { className: "stack" }, el("h1", {}, "Which one do you keep?"), el("p", {}, "“", ask, "”"), last && el("div", {}, back), error), page.row));
  }
  for (const lane of task.lanes) {
    let door = page.doors.get(lane.id);
    if (!door) {
      const error = el("p", { className: "error", role: "alert" });
      const keep = el("button", { type: "button", className: "main" }, "Keep this one");
      const stop = el("button", { type: "button", className: "quiet" }, "Stop");
      const open = el("a", { className: "button", href: lane.url ?? "#", target: "_blank", rel: "noreferrer" }, "Open");
      keep.addEventListener("click", doing(keep, error, async () => { await api("POST", `tasks/${task.id}/keep`, { lane: lane.id }); page = undefined; await look(); }));
      stop.addEventListener("click", doing(stop, error, async () => { await api("POST", `tasks/${task.id}/stop`, { lane: lane.id }); }));
      const stage = el("div", { className: "stage" });
      const log = el("div", { className: "log" });
      door = { keep, stop, open, stage, log };
      page.doors.set(lane.id, door);
      page.row.append(el("article", { className: "door" }, el("header", {}, el("h2", {}, lane.name), el("p", { className: "soft" }, lane.idea)), stage, log, el("footer", {}, keep, open, stop, error)));
    }
    const key = lane.url ? frameKey(lane) : lane.state;
    if (door.drawn !== key) {
      door.drawn = key;
      fill(door.stage, lane.url ? frame(lane) : el("p", {}, { working: "At work. The result opens here.", ready: "Finished without anything to show. What it says is below.", failed: "This one did not work out." }[lane.state]));
    }
    const from = lane.log.findLastIndex((one) => one.kind === "user") + 1;
    drawLog(door.log, lane.log.slice(from));
    door.keep.hidden = lane.state === "working";
    door.stop.hidden = lane.state !== "working";
    door.open.hidden = !lane.url;
    if (lane.url) door.open.href = lane.url;
  }
}

let current;
async function taskPage(id) {
  const here = ++visit;
  let seen;
  page = undefined;
  const look = async () => {
    clearTimeout(timer);
    let wait = 900;
    try {
      const task = await api("GET", `tasks/${id}${seen && page ? `?seen=${seen}` : ""}`);
      if (here !== visit) return;
      if (!task.same) {
        seen = task.revision;
        document.title = `${task.title} · Three Wishes`;
        if (task.status === "choose") choose(task, look);
        else onePage(task, look);
        current = { id, look, task };
      }
      if (!task.working) return;
    } catch (error) {
      if (here !== visit) return;
      if (error.status === 404) return fill(main, el("div", { className: "home" }, el("h1", {}, "This task is not here"), el("p", {}, "It belongs to another browser, or it was deleted."), el("a", { className: "button", href: "#/" }, "Start a new one")));
      if (!error.status) wait = 4000;
      else console.error(error);
    }
    timer = setTimeout(look, wait);
  };
  fill(main, el("div", { className: "task alone", role: "status", "aria-label": "Loading" }, el("div", { className: "log" }, bones("bubble", "line", "line", "line short", "block"))));
  await look();
}

// A page that breaks says so, and the agent can be sent to look.
addEventListener("message", (event) => {
  const { type, message } = event.data ?? {};
  if (type !== "three-wishes:broken" || page?.kind !== "one" || current?.task.working) return;
  if (event.source !== page.view.querySelector("iframe")?.contentWindow || page.view.querySelector(".broke")) return;
  const text = String(message).slice(0, 300);
  page.view.append(el("div", { className: "broke", role: "status" }, el("span", {}, "The page reports an error: ", el("code", {}, text)),
    el("button", { type: "button", className: "small", onclick: () => page.box.set(`The page reports this error in my browser. Find the cause and fix it: ${text}`) }, "Ask the agent to fix it")));
});

// The AI

let models = false;
let after;
function openAi(then) {
  if (shut()) return gate();
  after = typeof then === "function" ? then : after;
  $("ai-error").textContent = "";
  $("ai-key").value = "";
  $("ai-forget").hidden = !me.ai;
  if (me.ai) $("ai-provider").value = me.ai.provider;
  provider();
  if (!$("ai-dialog").open) $("ai-dialog").showModal();
}
function provider() {
  models = false;
  const chosen = me.providers.find((one) => one.id === $("ai-provider").value);
  $("ai-url-label").hidden = chosen.id !== "custom";
  $("ai-model-label").hidden = true;
  $("ai-submit").textContent = "Check key";
  fill($("ai-keys"), chosen.keys && el("a", { href: chosen.keys, target: "_blank", rel: "noreferrer" }, `Get a key from ${chosen.name}`));
}
async function connected() {
  await whoAmI();
  if (!ready()) return openAi();
  $("ai-dialog").close();
  const then = after;
  after = undefined;
  then?.();
}
$("ai-button").addEventListener("click", () => me && openAi());
for (const button of document.querySelectorAll(".closes")) button.addEventListener("click", () => { after = undefined; $("ai-dialog").close(); });
$("ai-provider").addEventListener("change", provider);
for (const id of ["ai-key", "ai-url"]) $(id).addEventListener("input", () => models && provider());
$("ai-form").addEventListener("submit", doing($("ai-submit"), $("ai-error"), async () => {
  const choice = { provider: $("ai-provider").value, key: $("ai-key").value.trim(), baseUrl: $("ai-url").value.trim() };
  if (!models) {
    const found = await api("POST", "ai", choice);
    if (!found.models.length) throw new Error("The key works, but it has no models to use");
    fill($("ai-model"), found.models.map((id) => el("option", { value: id }, id)));
    if (found.suggested) $("ai-model").value = found.suggested;
    $("ai-model-label").hidden = false;
    $("ai-submit").textContent = "Use this model";
    models = true;
    $("ai-model").focus();
    return;
  }
  await api("POST", "ai", { ...choice, model: $("ai-model").value });
  await connected();
}));
$("ai-forget").addEventListener("click", doing($("ai-forget"), $("ai-error"), async () => { await api("DELETE", "ai"); await whoAmI(); $("ai-dialog").close(); }));

// Coming in: the access code, the address, and the code from the mail, one after the other in the same place

let mailed = "";
function gate() {
  const step = me.code ? "code" : !me.signIn ? "" : mailed ? "pin" : "mail";
  const before = document.querySelector("#gate form:not([hidden])")?.id;
  document.body.classList.remove("waiting");
  document.body.classList.toggle("shut", Boolean(step));
  $("gate").hidden = !step;
  for (const name of ["code", "mail", "pin"]) $(`${name}-form`).hidden = name !== step;
  $("pin-to").textContent = mailed;
  if (step && before !== `${step}-form`) $(step).focus();
}
const enter = (name, job) => {
  const button = $(`${name}-form`).querySelector(".main");
  $(`${name}-form`).addEventListener("submit", doing(button, $(`${name}-error`), async () => {
    button.classList.add("busy");
    try { await job(); } finally { button.classList.remove("busy"); }
  }));
};
enter("code", async () => { await api("POST", "code", { code: $("code").value }); await route(); });
enter("mail", async () => {
  const email = $("mail").value.trim();
  await api("POST", "person/code", { email });
  mailed = email;
  $("pin").value = $("pin-error").textContent = "";
  gate();
});
enter("pin", async () => { await api("POST", "person", { code: $("pin").value }); mailed = ""; await route(); });
$("pin").addEventListener("input", () => /^\s*(\d\s*){6}$/.test($("pin").value) && $("pin-form").requestSubmit());
$("pin-other").addEventListener("click", () => { mailed = ""; gate(); });
$("pin-again").addEventListener("click", doing($("pin-again"), $("pin-error"), async () => { await api("POST", "person/code", { email: mailed }); $("pin").value = ""; $("pin").focus(); $("pin-again").textContent = "Another code is on its way"; }));

$("sign-out").addEventListener("click", async () => { await api("DELETE", "person").catch(() => {}); found = undefined; location.hash = "#/"; await route(); });

// Box is connected in a window of its own, so that this page stays as it is. The window comes back here with a code, hands
// it in, tells this page, and closes.

const boxes = new BroadcastChannel("three-wishes-box");
boxes.onmessage = async ({ data }) => {
  $("box-connect-error").textContent = data.error ?? "";
  if (data.error) return;
  await whoAmI();
  if ($("box-dialog").open) pickFromBox(picks);
};
async function connectBox() {
  // Opened at once: a browser lets a page do so only right after a press.
  const own = open("", "", "width=560,height=760");
  try {
    const { url } = await api("POST", "box/start");
    localStorage.setItem("box-window", own ? String(Date.now()) : "");
    if (own) own.location = url;
    else location.href = url;
  } catch (error) {
    own?.close();
    throw error;
  }
}
/** Answers whether this is the window that Box was in, which is done with */
async function comeBack() {
  const query = new URLSearchParams(location.search);
  if (!query.has("state")) return false;
  history.replaceState(null, "", "/app");
  const own = Number(localStorage.getItem("box-window")) > Date.now() - 900_000;
  localStorage.removeItem("box-window");
  let error;
  try {
    if (!query.has("code")) throw new Error("Box was not connected");
    await api("POST", "back", { code: query.get("code"), state: query.get("state") });
  } catch (problem) {
    error = problem.message;
  }
  if (own) {
    boxes.postMessage({ error });
    document.body.replaceChildren(el("p", { className: "done" }, error ?? "Box is connected. You can close this window."));
    if (!error) window.close();
    return true;
  }
  if (error) { $("notice").textContent = error; $("notice").hidden = false; }
  return false;
}

// Files from Box

let picks;
let chosen = new Map();
const closeBox = () => { picks = undefined; $("box-dialog").close(); };
function pickFromBox(then) {
  if (shut()) return gate();
  picks = then;
  chosen = new Map();
  for (const id of ["box-error", "box-connect-error"]) $(id).textContent = "";
  $("box-connect").hidden = Boolean(me.box.name);
  $("box-pick").hidden = !me.box.name;
  // Without a message to add them to, there is nothing to pick for.
  $("box-add").hidden = !then;
  if (!$("box-dialog").open) $("box-dialog").showModal();
  if (me.box.name) void openFolder("0");
}
async function openFolder(id) {
  const list = $("box-list");
  fill(list, ["", "short", "", "short", ""].map((kind) => el("li", {}, bones(`line ${kind}`))));
  const count = () => { $("box-add").disabled = !chosen.size; $("box-add").textContent = chosen.size ? `Add ${chosen.size}` : "Add"; };
  count();
  try {
    const { path, entries } = await api("GET", `box/${id}`);
    fill($("box-path"), path.map((one, index) => [index > 0 && el("span", { "aria-hidden": "true" }, "/"), index < path.length - 1 ? el("button", { type: "button", className: "link", onclick: () => openFolder(one.id) }, one.name) : el("strong", {}, one.name)]));
    fill(list, entries.length ? entries.map((one) => {
      const tick = el("input", { type: "checkbox", checked: chosen.has(one.id), "aria-label": `Pick ${one.name}`, onchange: () => { if (tick.checked) chosen.set(one.id, one); else chosen.delete(one.id); count(); } });
      return el("li", {}, picks && tick, one.type === "folder" ? el("button", { type: "button", className: "link", onclick: () => openFolder(one.id) }, icon("folder"), one.name) : el("span", { className: "name" }, icon("file"), one.name));
    }) : el("li", { className: "empty" }, el("p", {}, "This folder is empty. Put files into it in Box, then look again. Files on this device need no Box: use “Add files”."),
      el("div", { className: "row" }, el("a", { className: "button", href: `https://app.box.com/folder/${id}`, target: "_blank", rel: "noreferrer" }, icon("open"), "Open Box"), el("button", { type: "button", className: "quiet", onclick: () => openFolder(id) }, icon("again"), "Look again"))));
  } catch (error) {
    fill(list);
    $("box-error").textContent = error.message;
    if (error.status === 409) { await whoAmI(); if (!me.box.name) { $("box-connect").hidden = false; $("box-pick").hidden = true; } }
  }
}
$("box-button").addEventListener("click", () => pickFromBox());
$("box-go").addEventListener("click", doing($("box-go"), $("box-connect-error"), connectBox));
$("box-add").addEventListener("click", () => { picks?.([...chosen.values()]); closeBox(); });
$("box-forget").addEventListener("click", doing($("box-forget"), $("box-error"), async () => { await api("DELETE", "box"); closeBox(); await whoAmI(); }));
for (const button of document.querySelectorAll(".closes-box")) button.addEventListener("click", closeBox);

// Tasks by what they were about

$("find").addEventListener("submit", async (event) => {
  event.preventDefault();
  const about = $("find-text").value.trim();
  found = undefined;
  $("find-says").textContent = "";
  if (about) {
    try {
      fill($("tasks"), bones("line", "line", "line").map((bone) => el("li", {}, bone)));
      found = (await api("POST", "find", { about })).tasks;
      if (!found.length) $("find-says").textContent = "Nothing like it was found";
    } catch (error) {
      $("find-says").textContent = error.message;
    }
  }
  rail();
});
$("find-text").addEventListener("input", () => { if (!$("find-text").value && found) { found = undefined; $("find-says").textContent = ""; rail(); } });

async function route() {
  const id = location.hash.slice(2);
  clearTimeout(timer);
  try {
    await whoAmI();
    if (shut()) return;
    if (!$("ai-provider").options.length) fill($("ai-provider"), me.providers.map((one) => el("option", { value: one.id }, one.name)));
    if (id) return await taskPage(id);
    visit++;
    page = current = undefined;
    document.title = "Three Wishes";
    home();
  } catch (error) {
    fill(main, el("div", { className: "home" }, el("p", { className: "error", role: "alert" }, error.message), el("button", { type: "button", onclick: () => location.reload() }, "Try again")));
  }
}
addEventListener("hashchange", route);
if (!(await comeBack())) await route();
