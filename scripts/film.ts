// Films the workspace as a person uses it, and puts the demo video together. It needs ffmpeg, and Edge or Chrome.
//   CODE=access-code node --experimental-strip-types scripts/film.ts record https://ADDRESS video
//   node --experimental-strip-types scripts/film.ts cut video [shots FILM]
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";

const [does, ...rest] = process.argv.slice(2);
const WIDE = 1920;
const HIGH = 1080;
/** What is filmed. The captions have the rest, so that they cover nothing. */
const SHOWN = 960;
const VIEW = { width: 1440, height: 720 };
interface Scene { name: string; frames: { file: string; at: number }[]; end: number }

// A closed frame in a process of its own is filmed at another scale than the page around it.
const open = (...more: string[]) => chromium.launch({ channel: process.env.CHANNEL ?? "msedge", args: [...more, "--disable-features=IsolateSandboxedIframes", "--disable-site-isolation-trials"] });

async function record(at: string, out: string) {
  rmSync(path.join(out, "frames"), { recursive: true, force: true });
  mkdirSync(path.join(out, "frames"), { recursive: true });
  // Set for the whole browser, the scale is that of the frames too.
  const browser = await open(`--force-device-scale-factor=${WIDE / VIEW.width}`, `--window-size=${VIEW.width},${VIEW.height}`);
  const context = await browser.newContext({ viewport: null });
  const page = await context.newPage();
  await page.addInitScript(() => {
    // A headless browser draws no pointer.
    if (window !== top) return;
    addEventListener("DOMContentLoaded", () => {
      const dot = document.createElement("div");
      dot.style.cssText = "position:fixed;z-index:2147483647;pointer-events:none;width:26px;height:26px;margin:-3px 0 0 -3px;transition:transform .12s;background:url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M3 2l7 18 2.500-7.500L20 10z' fill='%23fff' stroke='%23111' stroke-width='1.600' stroke-linejoin='round'/%3E%3C/svg%3E\") no-repeat;left:-50px;top:-50px";
      document.documentElement.append(dot);
      addEventListener("mousemove", (event) => { dot.style.left = `${event.clientX}px`; dot.style.top = `${event.clientY}px`; }, true);
      addEventListener("mousedown", () => (dot.style.transform = "scale(.8)"), true);
      addEventListener("mouseup", () => (dot.style.transform = ""), true);
      // Over a frame the page hears nothing of the mouse. The script says where it is.
      Object.assign(window, { moveDot: (x: number, y: number) => { dot.style.left = `${x}px`; dot.style.top = `${y}px`; } });
    });
  });
  const scenes: Scene[] = [];
  let scene: Scene | undefined;
  let count = 0;
  const cdp = await context.newCDPSession(page);
  const { windowId } = await cdp.send("Browser.getWindowForTarget");
  for (let tries = 0; tries < 4; tries++) {
    const [width, height] = await page.evaluate(() => [innerWidth, innerHeight]);
    if (Math.abs(width - VIEW.width) < 2 && Math.abs(height - VIEW.height) < 2) break;
    const { bounds } = await cdp.send("Browser.getWindowBounds", { windowId });
    await cdp.send("Browser.setWindowBounds", { windowId, bounds: { width: bounds.width! + VIEW.width - width, height: bounds.height! + VIEW.height - height } });
    await page.waitForTimeout(300);
  }
  cdp.on("Page.screencastFrame", ({ data, sessionId }) => {
    void cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
    if (!scene) return;
    const file = path.join("frames", `${String(++count).padStart(6, "0")}.jpg`);
    writeFileSync(path.join(out, file), Buffer.from(data, "base64"));
    scene.frames.push({ file, at: Date.now() });
  });
  await cdp.send("Page.startScreencast", { format: "jpeg", quality: 92, maxWidth: WIDE, maxHeight: SHOWN, everyNthFrame: 2 });
  const begin = async (name: string) => {
    if (scene) scene.end = Date.now();
    scene = { name, frames: [], end: 0 };
    scenes.push(scene);
    // A page that stands still sends no frame.
    const file = path.join("frames", `${String(++count).padStart(6, "0")}.jpg`);
    await page.screenshot({ path: path.join(out, file), type: "jpeg", quality: 92 });
    scene.frames.push({ file, at: Date.now() });
    writeFileSync(path.join(out, "scenes.json"), JSON.stringify(scenes));
    console.log(new Date().toISOString().slice(11, 19), name);
  };
  let mouse = { x: 720, y: 500 };
  async function go(x: number, y: number) {
    const from = mouse;
    for (let step = 1; step <= 22; step++) {
      const part = 0.5 - Math.cos((Math.PI * step) / 22) / 2;
      mouse = { x: from.x + (x - from.x) * part, y: from.y + (y - from.y) * part };
      await page.mouse.move(mouse.x, mouse.y);
      await page.evaluate(([x, y]) => (window as any).moveDot?.(x, y), [mouse.x, mouse.y]);
      await page.waitForTimeout(16);
    }
  }
  async function press(target: ReturnType<Page["locator"]>) {
    await target.scrollIntoViewIfNeeded();
    const box = (await target.boundingBox())!;
    await go(box.x + Math.min(box.width / 2, 200), box.y + box.height / 2);
    await page.waitForTimeout(250);
    await page.mouse.down();
    await page.waitForTimeout(90);
    await page.mouse.up();
  }
  const still = (ms: number) => page.waitForTimeout(ms);
  const type = async (label: string, text: string) => {
    await press(page.getByLabel(label));
    await page.keyboard.type(text, { delay: 34 });
  };

  try {
    // Behind the scenes: the code is not for the film.
    await page.goto(`${at}/app`);
    if (process.env.CODE) {
      await page.evaluate(async (code) => { await fetch("/api/code", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) }); }, process.env.CODE);
      await page.reload();
    }
    await page.getByRole("heading", { name: "What should be done?" }).waitFor();
    await still(800);

    await begin("home");
    await still(1800);
    await type("What should be done?", process.env.TASK ?? "Build a small app to split a restaurant bill with friends, in rupees, with a tip");
    await still(500);
    await press(page.getByText("Try 3 ways"));
    await still(900);
    await press(page.getByRole("button", { name: "Start" }));
    await begin("fork");
    await page.getByRole("heading", { name: "Which one do you keep?" }).waitFor({ timeout: 300_000 });
    await still(4000);
    await begin("work");
    const allDone = page.waitForFunction(() => [...document.querySelectorAll<HTMLElement>(".door footer .main")].every((one) => !one.hidden), undefined, { timeout: 1_200_000 });
    let over = false;
    void allDone.then(() => (over = true), () => (over = true));
    // Now the work, now the results, as somebody who waits would look.
    while (!over) {
      await page.locator("#main").evaluate((node) => node.scrollTo({ top: node.scrollHeight, behavior: "smooth" }));
      await Promise.race([allDone.catch(() => {}), still(9000)]);
      await page.locator("#main").evaluate((node) => node.scrollTo({ top: 0, behavior: "smooth" }));
      await Promise.race([allDone.catch(() => {}), still(6000)]);
    }
    await allDone;
    await page.locator("#main").evaluate((node) => node.scrollTo({ top: 170, behavior: "smooth" }));
    await still(1500);
    await begin("three");
    for (let index = 0; index < 3; index++) {
      const box = await page.locator(".door .stage").nth(index).boundingBox();
      if (!box) continue;
      await go(box.x + box.width / 2, box.y + box.height / 2);
      await still(700);
      for (let turn = 0; turn < 5; turn++) { await page.mouse.wheel(0, 70); await still(130); }
      await still(900);
    }
    await begin("keep");
    const which = Number(process.env.KEEP ?? 1);
    await press(page.getByRole("button", { name: "Keep this one" }).nth(which));
    await page.locator(".result iframe").waitFor({ timeout: 60_000 });
    await still(3500);
    await begin("ask");
    await type("What next?", process.env.CHANGE ?? "Add a dark mode with a switch at the top");
    await still(300);
    await press(page.getByRole("button", { name: "Send" }));
    await page.getByRole("button", { name: "Stop the agent" }).waitFor({ timeout: 60_000 });
    await begin("changing");
    await page.getByRole("button", { name: "Stop the agent" }).waitFor({ state: "hidden", timeout: 1_200_000 });
    await still(2500);
    await begin("changed");
    const stage = (await page.locator(".result iframe").boundingBox())!;
    await go(stage.x + stage.width / 2, stage.y + 120);
    await still(3500);
    await press(page.getByRole("button", { name: /^Files/ }));
    await still(2500);
    await press(page.locator(".result .bar button").first());
    await still(1500);
    await begin("back");
    const back = page.getByRole("button", { name: "Go back to before this" }).last();
    await press(back);
    await still(900);
    await press(page.getByRole("button", { name: "Delete everything after" }));
    await page.waitForFunction(() => document.querySelectorAll(".said").length === 1, undefined, { timeout: 60_000 });
    await still(4000);
    await begin("ai");
    await press(page.locator("#ai-button"));
    await still(3500);
    await begin("end");
  } catch (error) {
    console.error((error as Error).message);
    await page.screenshot({ path: path.join(out, "stopped.png") });
    process.exitCode = 1;
  }
  if (scene) scene.end = Date.now();
  writeFileSync(path.join(out, "scenes.json"), JSON.stringify(scenes));
  writeFileSync(path.join(out, "page.txt"), page.url());
  await browser.close();
}

// The film

interface Shot { scene?: string; card?: string; seconds: number; caption?: string; clock?: boolean }

async function cut(out: string, plan = "shots", film = "three-wishes-demo") {
  const { shots } = JSON.parse(readFileSync(path.join(out, `${plan}.json`), "utf8")) as { shots: Shot[] };
  const scenes: Scene[] = existsSync(path.join(out, "scenes.json")) ? JSON.parse(readFileSync(path.join(out, "scenes.json"), "utf8")) : [];
  const parts = path.join(out, "parts");
  rmSync(parts, { recursive: true, force: true });
  mkdirSync(parts, { recursive: true });
  const browser: Browser = await open();
  const page = await browser.newPage({ viewport: { width: WIDE, height: HIGH } });
  const font = (name: string) => `data:font/woff2;base64,${readFileSync(new URL(`../public/fonts/${name}.woff2`, import.meta.url)).toString("base64")}`;
  const style = `<style>@font-face{font-family:Display;src:url(${font("display")})}@font-face{font-family:Text;src:url(${font("text")});font-weight:400 700}
    *{box-sizing:border-box;margin:0}body{width:${WIDE}px;height:${HIGH}px;font:500 34px/1.4 Text;color:#23204d;overflow:hidden}
    h1{font:400 150px/1.05 Display;letter-spacing:-.015em}h2{font:400 84px/1.1 Display}
    .card{height:100%;background:#f4b52c;display:grid;place-content:center;justify-items:center;text-align:center;gap:36px;padding:90px}
    .caption{position:absolute;left:0;right:0;bottom:0;height:${HIGH - SHOWN}px;background:#23204d;color:#fff9ea;display:grid;place-content:center;text-align:center;font:600 37px/1.25 Text;padding:0 60px}
    .clock{position:absolute;right:44px;top:44px;background:#17695a;color:#fff;border-radius:14px;padding:10px 24px;font:600 30px/1.3 Text}</style>`;
  const draw = async (html: string, file: string, clear: boolean) => {
    await page.setContent(`<!doctype html>${style}<body style="${clear ? "background:transparent" : ""}">${html}</body>`);
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: path.join(parts, file), omitBackground: clear });
  };
  const ffmpeg = (...args: string[]) => execFileSync("ffmpeg", ["-y", "-loglevel", "error", ...args], { cwd: out, stdio: ["ignore", "inherit", "inherit"] });
  const list: string[] = [];
  const titles: string[] = [];
  let at = 0;
  for (const [index, shot] of shots.entries()) {
    const name = String(index).padStart(2, "0");
    const input: string[] = [];
    let speed = 1;
    if (shot.card) {
      await draw(`<div class="card">${shot.card.replace(/src='([\w.-]+)'/g, (_, file) => `src="data:image/png;base64,${readFileSync(path.join(out, file)).toString("base64")}"`)}</div>`, `${name}-base.png`, false);
      input.push("-loop", "1", "-t", String(shot.seconds), "-i", `parts/${name}-base.png`);
    } else {
      const scene = scenes.find((one) => one.name === shot.scene);
      if (!scene?.frames.length) throw new Error(`there is no scene ${shot.scene}`);
      const real = (scene.end - scene.frames[0].at) / 1000;
      speed = Math.max(real / shot.seconds, 0.01);
      const lines = scene.frames.map((frame, at) => `file '../${frame.file.replaceAll("\\", "/")}'\nduration ${Math.max(((scene.frames[at + 1]?.at ?? scene.end) - frame.at) / 1000 / speed, 0.001).toFixed(4)}`);
      writeFileSync(path.join(parts, `${name}.txt`), `${lines.join("\n")}\nfile '../${scene.frames.at(-1)!.file.replaceAll("\\", "/")}'\n`);
      input.push("-f", "concat", "-safe", "0", "-i", `parts/${name}.txt`);
      console.log(`${shot.scene}: ${real.toFixed(0)} s in ${shot.seconds} s`);
    }
    // What is sped up says so, and how long it took.
    const took = speed > 1.6 && !shot.card ? (speed * shot.seconds) : 0;
    const clock = took ? `<div class="clock">Sped up ${Math.round(speed)}×. It took ${took >= 90 ? `${Math.floor(took / 60)} min ${Math.round(took % 60)} s` : `${Math.round(took)} s`}</div>` : "";
    await draw(`${clock}${shot.caption ? `<div class="caption">${shot.caption}</div>` : ""}`, `${name}-over.png`, true);
    ffmpeg(...input, "-loop", "1", "-i", `parts/${name}-over.png`, "-filter_complex",
      `[0:v]scale=${WIDE}:${shot.card ? HIGH : SHOWN},pad=${WIDE}:${HIGH}:0:0,fps=30,setsar=1[a];[a][1:v]overlay=0:0:shortest=0,trim=duration=${shot.seconds},fade=t=in:st=0:d=0.25,format=yuv420p[v]`,
      "-map", "[v]", "-t", String(shot.seconds), "-c:v", "libx264", "-preset", "medium", "-crf", "19", "-r", "30", `parts/${name}.mp4`);
    list.push(`file '${name}.mp4'`);
    const stamp = (seconds: number) => new Date(seconds * 1000).toISOString().slice(11, 23).replace(".", ",");
    if (shot.caption) titles.push(`${titles.length + 1}\n${stamp(at)} --> ${stamp(at + shot.seconds)}\n${shot.caption.replace(/<[^>]+>/g, "")}\n`);
    at += shot.seconds;
  }
  await browser.close();
  writeFileSync(path.join(parts, "list.txt"), list.join("\n"));
  ffmpeg("-f", "concat", "-safe", "0", "-i", "parts/list.txt", "-f", "lavfi", "-t", String(at), "-i", "anullsrc=r=44100:cl=stereo", "-c:v", "copy", "-c:a", "aac", "-shortest", "-movflags", "+faststart", `${film}.mp4`);
  writeFileSync(path.join(out, `${film}.srt`), titles.join("\n"));
  console.log(`${path.join(out, `${film}.mp4`)}: ${Math.floor(at / 60)} min ${Math.round(at % 60)} s`);
}

if (does === "record") await record(rest[0], rest[1]);
else if (does === "cut") await cut(rest[0], rest[1], rest[2]);
else console.error("film.ts record ADDRESS OUT, or film.ts cut OUT");
