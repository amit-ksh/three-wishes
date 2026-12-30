// Films the workspace as a person uses it, and puts the demo video together. It needs ffmpeg, and Edge or Chrome.
//   CODE=access-code MAIL=address PIN=file node --experimental-strip-types scripts/film.ts record http://ADDRESS video PART
//   ELEVENLABS_API_KEY=… node --experimental-strip-types scripts/film.ts cut video [shots FILM]
// The parts are wish, memory, box and save, in that order, and speech and kept, which film pieces of
// wish again. PIN is where the code from the mail can be read. Before box, `box`
// in place of `record` opens a window, in which you sign in to Box yourself. SPOKEN is a WAV that the microphone hears.
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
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

/** The visitor that is filmed, between the parts */
const visitor = (out: string) => (existsSync(path.join(out, "visitor.json")) ? path.join(out, "visitor.json") : undefined);

async function signInToBox(at: string, out: string) {
  const browser = await chromium.launch({ channel: process.env.CHANNEL ?? "msedge", headless: false });
  const context = await browser.newContext({ storageState: visitor(out), viewport: null });
  const page = await context.newPage();
  await page.goto(`${at}/app`);
  await page.getByRole("button", { name: /Box/ }).first().click();
  console.log("Sign in to Box in the window that is open.");
  await page.waitForFunction(() => document.querySelector("#box-button")?.textContent?.startsWith("Box:"), undefined, { timeout: 540_000 });
  await context.storageState({ path: path.join(out, "visitor.json") });
  await browser.close();
  console.log("Box is connected.");
}

async function record(at: string, out: string, part: string) {
  mkdirSync(path.join(out, "frames"), { recursive: true });
  // Set for the whole browser, the scale is that of the frames too.
  const browser = await open(`--force-device-scale-factor=${WIDE / VIEW.width}`, `--window-size=${VIEW.width},${VIEW.height}`, ...(process.env.SPOKEN ? ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${process.env.SPOKEN}`] : []));
  const context = await browser.newContext({ viewport: null, storageState: part === "wish" ? undefined : visitor(out), permissions: ["microphone"] });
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
    const file = path.join("frames", `${part}-${String(++count).padStart(6, "0")}.jpg`);
    writeFileSync(path.join(out, file), Buffer.from(data, "base64"));
    scene.frames.push({ file, at: Date.now() });
  });
  await cdp.send("Page.startScreencast", { format: "jpeg", quality: 92, maxWidth: WIDE, maxHeight: SHOWN, everyNthFrame: 2 });
  const begin = async (name: string) => {
    if (scene) scene.end = Date.now();
    scene = { name, frames: [], end: 0 };
    scenes.push(scene);
    // A page that stands still sends no frame.
    const file = path.join("frames", `${part}-${String(++count).padStart(6, "0")}.jpg`);
    await page.screenshot({ path: path.join(out, file), type: "jpeg", quality: 92 });
    scene.frames.push({ file, at: Date.now() });
    writeFileSync(path.join(out, `scenes-${part}.json`), JSON.stringify(scenes));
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
    const roll = (top: number) => page.locator("#main").evaluate((node, top) => node.scrollTo({ top: top < 0 ? node.scrollHeight : top, behavior: "smooth" }), top);
    const finished = () => page.getByRole("button", { name: "Stop the agent" }).waitFor({ state: "hidden", timeout: 1_200_000 });
    const start = async (task: string) => {
      await type("What should be done?", task);
      await still(500);
      await press(page.getByRole("button", { name: "Start", exact: true }));
      await page.getByRole("button", { name: "Stop the agent" }).waitFor({ timeout: 60_000 });
    };
    /** Looks over what is shown, as somebody who reads it */
    const read = async (turns: number) => {
      const stage = (await page.locator(".result iframe").boundingBox())!;
      await go(stage.x + stage.width / 2, stage.y + stage.height / 2);
      await still(1200);
      for (let turn = 0; turn < turns; turn++) { await page.mouse.wheel(0, 60); await still(110); }
      await still(1500);
    };

    const speak = async () => {
      await begin("speak");
      await press(page.getByRole("button", { name: "Speak" }));
      await page.getByRole("button", { name: /^Stop/ }).waitFor();
      await begin("spoken");
      await go(1000, 300);
      await still(Number(process.env.SPOKEN_MS ?? 6_000));
      await press(page.getByRole("button", { name: /^Stop/ }));
      await page.getByRole("button", { name: "Speak" }).waitFor();
      await still(1400);
      await begin("ways");
    };

    if (part === "wish") {
      await page.goto(at);
      await still(1500);
      await begin("site");
      await still(2200);
      const long = await page.evaluate(() => document.documentElement.scrollHeight - innerHeight);
      for (let top = 0; top < Math.min(long, 1900); top += 9) { await page.evaluate((top) => scrollTo({ top, behavior: "instant" }), top); await still(16); }
      await still(700);
      await page.evaluate(() => scrollTo({ top: 0, behavior: "smooth" }));
      await still(1100);
      await press(page.getByRole("link", { name: "Open the workspace" }).first());
      await page.locator("#code").waitFor();
      await begin("enter");
      await still(700);
      await type("Access code", process.env.CODE ?? "");
      await press(page.getByRole("button", { name: "Continue" }));
      await page.locator("#mail").waitFor();
      await still(400);
      await type("E-mail", process.env.MAIL ?? "");
      await press(page.getByRole("button", { name: "Send me a code" }));
      await page.locator("#pin").waitFor();
      await still(900);
      await type("Code from the mail", readFileSync(process.env.PIN!, "utf8").trim());
      await page.getByRole("heading", { name: "What should be done?" }).waitFor();
      await context.storageState({ path: path.join(out, "visitor.json") });
      await still(900);
      await speak();
      await press(page.getByText("Try 3 ways"));
      await still(900);
      await press(page.getByRole("button", { name: "Start", exact: true }));
      await begin("fork");
      await page.getByRole("heading", { name: "Which one do you keep?" }).waitFor({ timeout: 300_000 });
      await still(3500);
      await begin("work");
      const allDone = page.waitForFunction(() => [...document.querySelectorAll<HTMLElement>(".door footer .main")].every((one) => !one.hidden), undefined, { timeout: 1_200_000 });
      let over = false;
      void allDone.then(() => (over = true), () => (over = true));
      // The camera stands still where both the work and the results are seen: sped up, every move would flicker.
      await roll(-1);
      while (!over) {
        await Promise.race([allDone.catch(() => {}), still(5000)]);
        await page.locator("#main").evaluate((node) => (node.scrollTop = node.scrollHeight));
      }
      await allDone;
      await roll(170);
      await still(1800);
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
      await press(page.getByRole("button", { name: "Keep this one" }).nth(Number(process.env.KEEP ?? 1)));
      await page.locator(".result iframe").waitFor({ timeout: 60_000 });
      await still(3500);
    } else {
      await page.goto(`${at}/app`);
      await page.getByRole("heading", { name: "What should be done?" }).waitFor();
      await still(1200);
    }

    if (part === "speech") {
      // As it was before the wish was made
      await page.evaluate(() => (document.getElementById("tasks")!.style.visibility = "hidden"));
      await speak();
      await press(page.getByText("Try 3 ways"));
      await still(900);
    }

    if (part === "kept") {
      await page.locator("#tasks a").last().click();
      await page.locator(".result iframe").waitFor();
      // What comes later in the film is not there yet.
      await page.evaluate(() => { document.getElementById("find")!.style.display = "none"; for (const one of [...document.querySelectorAll<HTMLElement>("#tasks li")].slice(0, -1)) one.style.display = "none"; });
      await page.locator(".result iframe").waitFor();
      const from = Date.now();
      await page.locator(".arriving").waitFor({ state: "detached", timeout: 60_000 });
      console.log(`the result was there after ${Date.now() - from} ms`);
      await still(1200);
      await begin("kept");
      await read(22);
    }

    if (part === "memory") {
      await begin("again");
      await still(500);
      await start(process.env.TASK ?? "Make the bill splitter from earlier ready for a weekend trip: several bills, who paid each, and who owes whom");
      await begin("recall");
      await finished();
      await still(2500);
      await begin("recalled");
      await read(6);
    }

    if (part === "save") {
      await page.locator("#tasks a").first().click();
      await page.locator(".result iframe").waitFor();
      await page.locator(".arriving").waitFor({ state: "detached", timeout: 60_000 });
      await still(1000);
      await begin("save");
      await press(page.getByRole("button", { name: /^Files/ }));
      await still(1200);
      // What the agent made, and not the invoices that came from there
      await press(page.locator(".files li").filter({ hasText: process.env.SAVE ?? ".html" }).first().getByRole("button", { name: "Save to Box" }));
      await page.getByRole("link", { name: "Saved. Open in Box" }).waitFor({ timeout: 60_000 });
      await still(2500);
    }

    if (part === "box") {
      await begin("pick");
      await still(500);
      await press(page.getByRole("button", { name: "From Box" }));
      const files = page.getByRole("checkbox", { name: new RegExp(process.env.FILES ?? "^Pick 2026-") });
      await files.first().waitFor();
      await still(1200);
      for (let index = 0; index < (await files.count()); index++) await press(files.nth(index));
      await still(700);
      await press(page.locator("#box-add"));
      await still(600);
      await start(process.env.TASK ?? "Make a one-page report from these invoices: what the café spends by month and supplier, and what got more expensive");
      await begin("invoices");
      await finished();
      await still(2500);
      await begin("report");
      await read(12);
    }
    await begin("end");
  } catch (error) {
    console.error((error as Error).message);
    await page.screenshot({ path: path.join(out, "stopped.png") });
    process.exitCode = 1;
  }
  if (scene) scene.end = Date.now();
  writeFileSync(path.join(out, `scenes-${part}.json`), JSON.stringify(scenes));
  await browser.close();
}

// The film

interface Shot {
  scene?: string;
  card?: string;
  /** At least. What is said may take longer */
  seconds: number;
  /** Read out, and written below */
  say?: string;
  /** Written in place of what is said */
  caption?: string;
  /** Another sound of the scene, such as what somebody spoke */
  sound?: string;
}

/** Reads a line out, and keeps it: the same line costs nothing the next time */
async function narrate(out: string, text: string): Promise<string> {
  const key = process.env.ELEVENLABS_API_KEY;
  const voice = process.env.VOICE ?? "cjVigY5qzO86Huf0OWal";
  const file = path.join("voice", `${createHash("sha256").update(voice + text).digest("hex").slice(0, 16)}.mp3`);
  if (existsSync(path.join(out, file))) return file;
  if (!key) throw new Error("Set ELEVENLABS_API_KEY");
  mkdirSync(path.join(out, "voice"), { recursive: true });
  const answer = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voice}?output_format=mp3_44100_128`, { method: "POST", headers: { "xi-api-key": key, "content-type": "application/json" }, body: JSON.stringify({ text, model_id: "eleven_multilingual_v2" }) });
  if (!answer.ok) throw new Error(`ElevenLabs: ${answer.status} ${(await answer.text()).slice(0, 200)}`);
  writeFileSync(path.join(out, file), Buffer.from(await answer.arrayBuffer()));
  return file;
}
const lengthOf = (file: string) => Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], { encoding: "utf8" }));

async function cut(out: string, plan = "shots", film = "three-wishes-demo") {
  const { shots } = JSON.parse(readFileSync(path.join(out, `${plan}.json`), "utf8")) as { shots: Shot[] };
  const scenes: Scene[] = ["speech", "wish", "kept", "memory", "save", "box"].flatMap((part) => (existsSync(path.join(out, `scenes-${part}.json`)) ? JSON.parse(readFileSync(path.join(out, `scenes-${part}.json`), "utf8")) : []));
  const parts = path.join(out, "parts");
  rmSync(parts, { recursive: true, force: true });
  mkdirSync(parts, { recursive: true });
  const browser: Browser = await open();
  const page = await browser.newPage({ viewport: { width: WIDE, height: HIGH } });
  const font = (name: string) => `data:font/woff2;base64,${readFileSync(new URL(`../public/fonts/${name}.woff2`, import.meta.url)).toString("base64")}`;
  const style = `<style>@font-face{font-family:Display;src:url(${font("display")})}@font-face{font-family:Text;src:url(${font("text")});font-weight:400 700}
    *{box-sizing:border-box;margin:0}body{width:${WIDE}px;height:${HIGH}px;font:500 34px/1.4 Text;color:#23204d;overflow:hidden}
    h1{font:400 150px/1.05 Display;letter-spacing:-.015em}h2{font:400 84px/1.1 Display}
    .card{height:100%;background:#f4b52c;display:grid;place-content:center;justify-items:center;text-align:center;gap:36px;padding:90px 90px 190px}
    .flow{display:flex;align-items:center;gap:26px}.flow b{background:#fff9ea;border-radius:20px;padding:30px 40px;font:400 46px/1.2 Display}.flow small{display:block;font:500 30px/1.3 Text;margin-top:10px}.flow i{font:600 32px Text}
    .caption{position:absolute;left:0;right:0;bottom:0;height:${HIGH - SHOWN}px;background:#23204d;color:#fff9ea;display:grid;place-content:center;text-align:center;font:600 37px/1.25 Text;padding:0 60px;text-wrap:balance}
    .clock{position:absolute;right:44px;top:44px;background:#17695a;color:#fff;border-radius:14px;padding:10px 24px;font:600 30px/1.3 Text}</style>`;
  const draw = async (html: string, file: string, clear: boolean) => {
    await page.setContent(`<!doctype html>${style}<body style="${clear ? "background:transparent" : ""}">${html}</body>`);
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: path.join(parts, file), omitBackground: clear });
  };
  const ffmpeg = (...args: string[]) => execFileSync("ffmpeg", ["-y", "-loglevel", "error", ...args], { cwd: out, stdio: ["ignore", "inherit", "inherit"] });
  /** Scenes are put together a few at a time */
  const waiting: string[][] = [];
  const together = async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) await promisify(execFile)("ffmpeg", ["-y", "-loglevel", "error", ...next], { cwd: out });
  };
  const list: string[] = [];
  const titles: string[] = [];
  let at = 0;
  const sounds: { file: string; at: number }[] = [];
  for (const [index, shot] of shots.entries()) {
    const said = shot.say && (await narrate(out, shot.say.replace(/<[^>]+>/g, "")));
    if (said) {
      sounds.push({ file: said, at: at + 0.35 });
      shot.seconds = Math.max(shot.seconds, lengthOf(path.join(out, said)) + 0.8);
    }
    if (shot.sound) sounds.push({ file: shot.sound, at: at + 0.2 });
    // Whole frames, or sound and picture part after some shots.
    shot.seconds = Math.ceil(shot.seconds * 30) / 30;
    shot.caption ??= shot.say;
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
    waiting.push([...input, "-loop", "1", "-i", `parts/${name}-over.png`, "-filter_complex",
      `[0:v]scale=${WIDE}:${shot.card ? HIGH : SHOWN},pad=${WIDE}:${HIGH}:0:0,fps=30,setsar=1[a];[a][1:v]overlay=0:0:shortest=0,trim=duration=${shot.seconds},fade=t=in:st=0:d=0.25,format=yuv420p[v]`,
      "-map", "[v]", "-t", String(shot.seconds), "-c:v", "libx264", "-preset", "medium", "-crf", "19", "-r", "30", `parts/${name}.mp4`]);
    list.push(`file '${name}.mp4'`);
    const stamp = (seconds: number) => new Date(seconds * 1000).toISOString().slice(11, 23).replace(".", ",");
    if (shot.caption) titles.push(`${titles.length + 1}\n${stamp(at)} --> ${stamp(at + shot.seconds)}\n${shot.caption.replace(/<[^>]+>/g, "")}\n`);
    at += shot.seconds;
  }
  await browser.close();
  await Promise.all([together(), together(), together()]);
  writeFileSync(path.join(parts, "list.txt"), list.join("\n"));
  ffmpeg("-f", "concat", "-safe", "0", "-i", "parts/list.txt", "-f", "lavfi", "-t", String(at), "-i", "anullsrc=r=44100:cl=stereo", ...sounds.flatMap(({ file }) => ["-i", file]), "-filter_complex",
    `${sounds.map((sound, index) => `[${index + 2}:a]aformat=sample_rates=44100:channel_layouts=stereo,adelay=${Math.round(sound.at * 1000)}:all=1[s${index}];`).join("")}[1:a]${sounds.map((_, index) => `[s${index}]`).join("")}amix=inputs=${sounds.length + 1}:duration=first:normalize=0,loudnorm=I=-16:TP=-1.5:LRA=11,aresample=44100[a]`,
    "-map", "0:v", "-map", "[a]", "-c:v", "copy", "-c:a", "aac", "-b:a", "160k", "-shortest", "-movflags", "+faststart", `${film}.mp4`);
  writeFileSync(path.join(out, `${film}.srt`), titles.join("\n"));
  console.log(`${path.join(out, `${film}.mp4`)}: ${Math.floor(at / 60)} min ${Math.round(at % 60)} s`);
}

if (does === "record") await record(rest[0], rest[1], rest[2] ?? "wish");
else if (does === "box") await signInToBox(rest[0], rest[1]);
else if (does === "cut") await cut(rest[0], rest[1], rest[2]);
else console.error("film.ts record ADDRESS OUT PART, film.ts box ADDRESS OUT, or film.ts cut OUT");
