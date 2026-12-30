// Does real tasks through the page as a person would, side by side, in the Edge or Chrome of this computer.
//   node --experimental-strip-types scripts/walk.ts http://127.0.0.1:8080 PICTURES [app research test three]
import { chromium, type Page } from "playwright-core";

const [at, pictures, ...only] = process.argv.slice(2);
const browser = await chromium.launch({ channel: process.env.CHANNEL ?? "msedge" });
const began = Date.now();
let failed = false;

async function walk(name: string, ask: string, then: (page: Page, say: (text: string) => void, shot: (step: string) => Promise<unknown>) => Promise<void>, three = false) {
  if (only.length && !only.includes(name)) return;
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const say = (text: string) => console.log(`${((Date.now() - began) / 1000).toFixed(0).padStart(4)} s  ${name}: ${text}`);
  const shot = (step: string) => page.screenshot({ path: `${pictures}/${name}-${step}.png`, fullPage: true });
  page.on("pageerror", (error) => say(`ERROR in the page: ${error.message}`));
  try {
    await page.goto(`${at}/app`);
    await page.getByLabel("What should be done?").fill(ask);
    if (three) await page.getByLabel("Try 3 ways").check();
    await shot("0");
    await page.getByRole("button", { name: "Start" }).click();
    await page.waitForTimeout(15_000);
    await shot("1-working");
    await then(page, say, shot);
  } catch (error) {
    failed = true;
    say(`stopped: ${(error as Error).message.split("\n")[0]}`);
    await shot("stopped");
  }
  await page.context().close();
}
const finished = (page: Page) => page.getByRole("button", { name: "Stop the agent" }).waitFor({ state: "hidden", timeout: 840_000 });
const report = async (page: Page, say: (text: string) => void) => {
  await finished(page);
  await page.waitForTimeout(2_000);
  say(`${await page.locator(".step").count()} steps, ${await page.locator(".step.bad").count()} failed. ${(await page.locator(".text").last().innerText()).slice(0, 700)}`);
};

await Promise.all([
  walk("app", "Build an app to split bills with my flatmates Ravi, Meera and Sam, in rupees. It should say who owes whom.", async (page, say, shot) => {
    await report(page, say);
    await shot("2-done");
    await page.getByLabel("What next?").fill("Add a button that removes a bill, and ask before it does");
    await page.getByRole("button", { name: "Send" }).click();
    await page.getByRole("button", { name: "Stop the agent" }).waitFor();
    await report(page, say);
    await shot("3-changed");
    await page.getByRole("button", { name: "Go back to before this" }).last().click();
    await page.getByRole("button", { name: "Delete everything after" }).click();
    await page.waitForFunction(() => document.querySelectorAll(".said").length === 1, undefined, { timeout: 30_000 });
    say("went back");
  }),
  walk("research", "What changed in the last two versions of Node.js that matters to someone who runs a small web server? One page, with links to the sources.", async (page, say, shot) => {
    await report(page, say);
    await shot("2-done");
  }),
  walk("test", "Test https://example.com on a phone and on a desktop screen. Tell me what is broken or could be better.", async (page, say, shot) => {
    await report(page, say);
    await shot("2-done");
  }),
  walk("three", "Make a one-page poster for a neighbourhood music night on 16 January at 7 pm in Indiranagar", async (page, say, shot) => {
    await page.getByRole("heading", { name: "Which one do you keep?" }).waitFor({ timeout: 300_000 });
    say("three are at work");
    await page.waitForFunction(() => [...document.querySelectorAll<HTMLElement>(".door footer .main")].every((one) => !one.hidden), undefined, { timeout: 840_000 });
    await page.waitForTimeout(2_000);
    await shot("2-done");
    await page.getByRole("button", { name: "Keep this one" }).nth(1).click();
    await page.locator(".result iframe").waitFor();
    await page.waitForTimeout(1_500);
    await shot("3-kept");
    say("kept one");
  }, true),
]);
await browser.close();
process.exit(failed ? 1 : 0);
