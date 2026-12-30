const $ = (id) => document.getElementById(id);
const main = $("main");
let me;
let timer;
/** Counts up with every page, so that an answer for one that was left is dropped */
let visit = 0;

function el(tag, props = {}, ...children) {
  const made = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith("on")) made.addEventListener(key.slice(2), value);
    else if (key in made && key !== "list") made[key] = value;
    else made.setAttribute(key, value);
  }
  made.append(...children.flat().filter((child) => child !== null && child !== undefined && child !== false));
  return made;
}

/** `replaceChildren`, for lists that have holes in them */
const fill = (node, ...children) => node.replaceChildren(...children.flat().filter((child) => child !== null && child !== undefined && child !== false && child !== ""));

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
  $("ai-button").textContent = me.ai ? `AI: ${me.ai.model}` : me.host ? "AI: included" : "Connect your AI";
  $("stand-in").hidden = me.real;
}
const hasAi = () => Boolean(me.ai || me.host);

/** Runs what a button does once at a time, and says beside it when that fails */
const doing = (button, error, job) => async (event) => {
  event?.preventDefault();
  error.textContent = "";
  button.disabled = true;
  try {
    await job();
  } catch (problem) {
    error.textContent = problem.message;
    if (problem.status === 402) openAi();
  } finally {
    button.disabled = false;
  }
};

// Home

const TRIES = ["Split bills with my three flatmates", "A packing list for five days in Goa", "Track my water and sleep, with streaks", "Plan this week's dinners and make the shopping list"];

function home() {
  const text = el("textarea", { id: "text", rows: 3, maxLength: 1500, placeholder: "I need an app that…", value: sessionStorage.getItem("wish") ?? "", oninput: () => sessionStorage.setItem("wish", text.value) });
  text.setAttribute("aria-label", "Your wish");
  const error = el("p", { className: "error", role: "alert" });
  const button = el("button", { className: "main" }, "Grant my wish");
  const submit = doing(button, error, async () => {
    if (!hasAi()) return openAi(submit);
    const { id } = await api("POST", "wishes", { text: text.value });
    sessionStorage.removeItem("wish");
    location.hash = `#/${id}`;
  });
  text.addEventListener("keydown", (event) => event.key === "Enter" && (event.ctrlKey || event.metaKey) && submit(event));
  main.replaceChildren(
    el("div", { className: "home" },
      el("section", { className: "wish" },
        el("h1", {}, "Wish for an app"),
        el("p", { className: "lead" }, "Say what you need. You get three that work. Keep the one you like."),
        el("form", { onsubmit: submit }, text, el("div", { className: "row" }, el("span", { className: "soft" }, "Usually takes a few minutes"), button)),
        error,
        el("div", { className: "tries" }, TRIES.map((one) => el("button", { type: "button", onclick: () => { text.value = one; sessionStorage.setItem("wish", one); text.focus(); } }, one)))),
      me.wishes.length > 0 && el("section", { className: "shelf" },
        el("h2", {}, "Your apps"),
        el("ul", {}, me.wishes.map((wish) => el("li", {}, el("a", { href: `#/${wish.id}` },
          el("span", { className: "emoji" }, wish.emoji || "✨"),
          el("strong", {}, wish.title || wish.text.slice(0, 40)),
          el("span", { className: "soft" }, { granting: "Being made", choose: "Choose one of three", kept: "Ready to use", changing: "Being changed", failed: "Did not work out" }[wish.status]))))))),
  );
}

// One wish

const STATES = { waiting: "Being planned", building: "Building", checking: "Testing it in its machine", fixing: "Mending a fault", failed: "This one did not work out" };
const time = (ms) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);

function steps(wish) {
  return el("ul", { className: "steps", "aria-label": "What the agent did" }, wish.steps.map((step) => el("li", {}, step.text, step.ms !== undefined && [" in ", el("span", {}, time(step.ms))])));
}

const frame = (variant, title) => el("iframe", { src: variant.url, title, sandbox: "allow-scripts allow-forms allow-modals allow-downloads" });

/** The frames stay where they are between two looks at the server: a frame that is moved loses what is typed in it. */
const doors = new Map();

function choose(wish, reload) {
  let page = main.querySelector(".granting");
  if (!page) {
    doors.clear();
    page = el("div", { className: "granting" }, el("div", { className: "stack head" }), el("div", { className: "doors" }), el("div", { className: "log" }));
    main.replaceChildren(page);
  }
  const ready = wish.status === "choose";
  const head = JSON.stringify([wish.title, wish.status, wish.error]);
  if (page.dataset.head !== head) {
    page.dataset.head = head;
    fill(page.querySelector(".head"),
      el("h1", {}, ready ? "Which one do you keep?" : wish.status === "failed" ? "This wish did not work out" : "Three are on their way"),
      el("p", { className: "said" }, "“", wish.text, "”"),
      ready && el("p", {}, "Try them. Each keeps what you put in."),
      wish.error && el("p", { className: "error", role: "alert" }, wish.error),
      wish.status === "failed" && el("div", { className: "row" }, el("button", { className: "main", type: "button", onclick: () => { sessionStorage.setItem("wish", wish.text); location.hash = "#/"; } }, "Try it again")));
  }
  page.querySelector(".log").replaceChildren(steps(wish));
  const row = page.querySelector(".doors");
  row.hidden = wish.status === "failed";
  const shown = wish.variants.length ? wish.variants : [0, 1, 2].map((id) => ({ id, name: ["First", "Second", "Third"][id], idea: "", status: "waiting" }));
  if (wish.variants.length && doors.has(0)) { doors.clear(); row.replaceChildren(); }
  for (const variant of shown) {
    let door = doors.get(variant.id);
    if (!door) {
      const state = el("p", { className: "state" });
      const error = el("p", { className: "error", role: "alert" });
      const keep = el("button", { className: "main", type: "button" }, "Keep this one");
      const note = el("p", { className: "soft" });
      keep.addEventListener("click", doing(keep, error, async () => { await api("POST", `wishes/${wish.id}/pick`, { variant: variant.id }); reload(); }));
      const stage = el("div", { className: "stage" }, el("div", { className: "leaves" }, el("i"), el("i")), state);
      door = { root: el("article", { className: "door" }, el("header", {}, el("h2", {}, variant.name), el("p", { className: "soft" }, variant.idea)), stage, el("footer", {}, note, keep, error)), state, keep, note, stage };
      doors.set(variant.id, door);
      row.append(door.root);
    }
    const open = variant.status === "ready";
    if (open && !door.frame) {
      door.frame = frame(variant, variant.name);
      door.stage.prepend(door.frame);
    } else if (!open && door.frame) {
      door.frame.remove();
      door.frame = undefined;
    }
    door.root.classList.toggle("open", open);
    door.state.textContent = STATES[variant.status] ?? "";
    door.note.textContent = variant.note ?? "";
    door.note.hidden = !variant.note;
    door.keep.hidden = !(open && ready);
    door.root.querySelector("footer").hidden = !variant.note && door.keep.hidden;
  }
}

function kept(wish, reload) {
  const [app] = wish.variants;
  const now = JSON.stringify([wish.status, app.id, app.status, wish.error, app.note]);
  if (main.firstElementChild?.dataset.now === now) return;
  // The app stays in place while only what stands beside it changes.
  let page = main.querySelector(".kept");
  if (!page || page.dataset.app !== app.id || app.status !== "ready") {
    page = el("div", { className: "kept" }, el("div", { className: "frame" }, app.status === "ready" ? frame(app, wish.title) : el("p", { className: "loading" }, "Mending a fault…")), el("aside", { className: "side" }));
    page.dataset.app = app.id;
    main.replaceChildren(page);
  }
  page.dataset.now = now;
  const working = wish.status === "changing";
  const address = new URL(app.url, location.origin).href;
  const error = el("p", { className: "error", role: "alert" }, wish.error);
  const text = el("textarea", { rows: 3, maxLength: 1500, disabled: working, placeholder: "Add a dark mode, sort by date…" });
  const change = el("button", { className: "main", disabled: working }, working ? "Changing it…" : "Change it");
  const undo = el("button", { className: "quiet", type: "button", disabled: working }, "Undo last change");
  const copy = el("button", { className: "quiet", type: "button" }, "Copy link");
  const remove = el("button", { className: "quiet", type: "button", disabled: working }, "Delete app");
  copy.addEventListener("click", doing(copy, error, async () => { await navigator.clipboard.writeText(address); copy.textContent = "Copied"; }));
  undo.addEventListener("click", doing(undo, error, async () => { await api("POST", `wishes/${wish.id}/undo`); reload(); }));
  let sure = false;
  remove.addEventListener("click", doing(remove, error, async () => {
    if (!sure) { sure = true; remove.textContent = "Delete it and its data?"; return; }
    await api("DELETE", `wishes/${wish.id}`);
    location.hash = "#/";
  }));
  fill(page.querySelector(".side"),
    el("div", { className: "stack" }, el("h1", { style: "font-size: 2.2rem" }, `${wish.emoji} ${wish.title}`), app.note && el("p", { className: "soft" }, app.note)),
    el("div", { className: "stack" },
      el("div", { className: "row" }, el("a", { className: "button", href: app.url, target: "_blank", rel: "noreferrer" }, "Open full screen"), copy),
      el("p", { className: "soft" }, "Anyone with the link can use this app and see what is in it.")),
    el("form", { className: "stack", onsubmit: doing(change, error, async () => {
      if (!hasAi()) return openAi();
      await api("POST", `wishes/${wish.id}/change`, { text: text.value });
      reload();
    }) }, el("label", {}, "What should be different?", text), change, working && el("p", { className: "soft", role: "status" }, "You can go on using it. The new version takes over what is in it when it is ready.")),
    error,
    el("div", { className: "row" }, wish.canUndo && undo, remove),
    wish.canUndo && el("p", { className: "soft" }, "Undo goes back to the version before, with the data it had then."),
    steps(wish));
}

async function wishPage(id) {
  const here = ++visit;
  clearTimeout(timer);
  const look = async () => {
    clearTimeout(timer);
    let wait = 1200;
    try {
      const wish = await api("GET", `wishes/${id}`);
      if (here !== visit) return;
      document.title = `${wish.title || "Your wish"} · Three Wishes`;
      if (wish.variants.length === 1 && ["kept", "changing"].includes(wish.status)) kept(wish, look);
      else choose(wish, look);
      const still = wish.status !== "granting" && wish.status !== "changing" && wish.variants.every((variant) => ["ready", "failed"].includes(variant.status));
      if (still) return;
    } catch (error) {
      if (here !== visit) return;
      if (error.status) return main.replaceChildren(el("div", { className: "stack" }, el("h1", {}, "This wish is not here"), el("p", {}, "It belongs to another browser, or it was deleted."), el("p", {}, el("a", { href: "#/" }, "Make a wish"))));
      wait = 4000;
    }
    timer = setTimeout(look, wait);
  };
  current = { id, look };
  await look();
}
let current;

// A small app that breaks says so. The agent mends each one once.
const reported = new Map();
addEventListener("message", async (event) => {
  if (event.data?.type !== "three-wishes:broken" || !current) return;
  const from = [...main.querySelectorAll("iframe")].find((one) => one.contentWindow === event.source);
  const variant = from && new URL(from.src).pathname.split("/")[2];
  // Refused while the agent is at work on the others, so it is told again when it happens again.
  if (!variant || (reported.get(variant) ?? 0) >= 4) return;
  reported.set(variant, (reported.get(variant) ?? 0) + 1);
  const { fixing } = await api("POST", `wishes/${current.id}/broken`, { variant, message: String(event.data.message || "An error") }).catch(() => ({}));
  if (!fixing) return;
  reported.set(variant, 4);
  current?.look();
});

// The AI

let models = false;
let afterAi;

function openAi(then) {
  afterAi = typeof then === "function" ? then : undefined;
  $("ai-error").textContent = $("code-error").textContent = $("ai-key").value = "";
  $("code-form").hidden = !me.code;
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
  $("ai-keys").replaceChildren(...(chosen.keys ? [el("a", { href: chosen.keys, target: "_blank", rel: "noreferrer" }, `Get a key from ${chosen.name}`)] : []));
}

$("ai-button").addEventListener("click", () => me && openAi());
$("ai-close").addEventListener("click", () => $("ai-dialog").close());
$("ai-provider").addEventListener("change", provider);
for (const id of ["ai-key", "ai-url"]) $(id).addEventListener("input", () => models && provider());
$("ai-form").addEventListener("submit", doing($("ai-submit"), $("ai-error"), async () => {
  const choice = { provider: $("ai-provider").value, key: $("ai-key").value.trim(), baseUrl: $("ai-url").value.trim() };
  if (!models) {
    const found = await api("POST", "ai", choice);
    if (!found.models.length) throw new Error("The key works, but it has no models to use");
    $("ai-model").replaceChildren(...found.models.map((id) => el("option", { value: id }, id)));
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
$("code-form").addEventListener("submit", doing($("code-form").querySelector("button"), $("code-error"), async () => { await api("POST", "code", { code: $("code").value }); await connected(); }));
async function connected() {
  await whoAmI();
  $("ai-dialog").close();
  const then = afterAi;
  afterAi = undefined;
  then?.();
}

async function route() {
  const id = location.hash.slice(2);
  main.replaceChildren(el("p", { className: "loading" }, "Loading…"));
  try {
    if (id) {
      if (!me) await whoAmI();
      return await wishPage(id);
    }
    const here = ++visit;
    clearTimeout(timer);
    current = undefined;
    document.title = "Three Wishes";
    await whoAmI();
    if (here === visit) home();
  } catch (error) {
    main.replaceChildren(el("p", { className: "error", role: "alert" }, error.message), el("button", { type: "button", onclick: () => location.reload() }, "Try again"));
  }
}
addEventListener("hashchange", route);
api("GET", "me").then((found) => $("ai-provider").replaceChildren(...found.providers.map((one) => el("option", { value: one.id }, one.name)))).catch(() => {}).finally(route);
