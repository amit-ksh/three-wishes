// Walks through the app as a person would, in the Edge or Chrome of this computer, and takes pictures.
//   node --experimental-strip-types scripts/walk.ts http://127.0.0.1:8080 PICTURES ["a wish"]
import { chromium } from "playwright-core";

const [at, pictures, wish = "Split bills with my three flatmates Ravi, Meera and Sam"] = process.argv.slice(2);
const browser = await chromium.launch({ channel: process.env.CHANNEL ?? "msedge" });
const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
const errors: string[] = [];
page.on("pageerror", (error) => errors.push(`page: ${error.message}`));
page.on("console", (message) => message.type() === "error" && errors.push(`console: ${message.text()}`));
const shot = (name: string, fullPage = true) => page.screenshot({ path: `${pictures}/${name}.png`, fullPage });
const began = Date.now();
const say = (text: string) => console.log(`${((Date.now() - began) / 1000).toFixed(0).padStart(4)} s  ${text}`);

try {
  await page.goto(at);
  await page.locator("#text").fill(wish);
  await shot("1-home");
  await page.getByRole("button", { name: "Grant my wish" }).click();
  await page.locator(".doors").waitFor();
  await page.waitForTimeout(1500);
  await shot("2-granting");
  await page.locator(".door h2", { hasNotText: /^(First|Second|Third)$/ }).first().waitFor({ timeout: 300_000 });
  say("planned and forked");
  await page.getByRole("heading", { name: /Which one do you keep|did not work out/ }).waitFor({ timeout: 900_000 });
  await page.waitForTimeout(1500);
  say(`the first is ready: ${await page.locator("h1").innerText()}`);
  await page.waitForFunction(() => [...document.querySelectorAll(".door")].every((door) => door.classList.contains("open") || /did not work/.test(door.textContent ?? "")), undefined, { timeout: 900_000 });
  await page.waitForTimeout(1500);
  say("all are ready");
  await shot("3-choose");
  say((await page.locator(".steps li").allInnerTexts()).join(" | "));
  for (const door of await page.locator(".door").all()) say(`${await door.locator("h2").innerText()}: ${await door.locator("footer").innerText().catch(() => "")}`);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(1500);
  await shot("4-choose-phone");
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.getByRole("button", { name: "Keep this one" }).first().click();
  await page.locator(".kept iframe").waitFor();
  await page.waitForTimeout(1500);
  await shot("5-kept");
  await page.getByLabel("What should be different?").fill("Add a button that clears everything, and ask before it does");
  await page.getByRole("button", { name: "Change it" }).click();
  await page.getByRole("button", { name: "Undo last change" }).waitFor({ timeout: 600_000 });
  await page.waitForTimeout(1500);
  say(`changed: ${(await page.locator(".steps li").allInnerTexts()).join(" | ")}`);
  await shot("6-changed");
  await page.goto(at);
  await page.locator(".shelf a").first().waitFor();
  await shot("7-shelf");
} catch (error) {
  say(`stopped: ${(error as Error).message}`);
  await shot("stopped");
  process.exitCode = 1;
}
console.log(errors.length ? errors.join("\n") : "no errors in the browser");
await browser.close();
