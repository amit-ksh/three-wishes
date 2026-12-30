// Tries a page as a person would: loads it, looks for something to see, and presses its buttons.
// It reads {html, data} from stdin and prints a list of problems. It saves nothing.
import { JSDOM, VirtualConsole } from "jsdom";

let input = "";
for await (const chunk of process.stdin) input += chunk;
const { html, data } = JSON.parse(input);

const problems = new Set();
let doing = "loading the page";
const note = (error) => {
  const text = String(error?.detail?.message ?? error?.message ?? error);
  // What this stand-in for a browser lacks says nothing of the page.
  if (!/not implemented/i.test(text)) problems.add(`While ${doing}: ${text.slice(0, 300)}`);
};
const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const console_ = new VirtualConsole();
console_.on("jsdomError", note);
process.on("unhandledRejection", note);
process.on("uncaughtException", note);

const anything = () => new Proxy(function () {}, { get: (_, key) => (key === Symbol.toPrimitive ? () => 0 : anything()), apply: () => anything(), set: () => true });

const { window } = new JSDOM(html, {
  runScripts: "dangerously",
  pretendToBeVisual: true,
  url: "http://localhost/",
  virtualConsole: console_,
  beforeParse(window) {
    let kept = structuredClone(data);
    window.store = {
      load: async () => window.JSON.parse(JSON.stringify(kept)),
      save: async (value) => void (kept = JSON.parse(JSON.stringify(value))),
    };
    window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {} });
    window.alert = () => {};
    window.confirm = () => true;
    window.prompt = () => "Test";
    window.scrollTo = () => {};
    window.HTMLElement.prototype.scrollIntoView = () => {};
    window.HTMLCanvasElement.prototype.getContext = () => anything();
    window.HTMLDialogElement ??= window.HTMLElement;
    window.HTMLDialogElement.prototype.showModal ??= function () { this.open = true; };
    window.HTMLDialogElement.prototype.show ??= function () { this.open = true; };
    window.HTMLDialogElement.prototype.close ??= function () { this.open = false; };
    for (const name of ["ResizeObserver", "IntersectionObserver"]) window[name] ??= class { observe() {} unobserve() {} disconnect() {} };
    window.addEventListener("unhandledrejection", (event) => note(event.reason));
  },
});

await settle(400);
const { document } = window;
for (const element of document.querySelectorAll("script, style, template")) element.remove();
if (!document.body?.textContent.trim() && !document.querySelector("canvas, svg, input")) problems.add("The page shows nothing");

for (const button of [...document.querySelectorAll("button, [role=button], input[type=checkbox]")].slice(0, 25)) {
  if (!button.isConnected || button.disabled) continue;
  doing = `pressing "${(button.textContent.trim() || button.getAttribute("aria-label") || button.id || "a button").slice(0, 40)}"`;
  button.click();
  await settle(15);
}
await settle(150);

process.stdout.write(JSON.stringify([...problems].slice(0, 6)), () => process.exit(0));
