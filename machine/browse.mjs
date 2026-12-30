#!/usr/bin/env node
// A web page as text, from a real browser:  browse URL [--shot FILE.png] [--size 390x844] [--links]
import { chromium } from "/app/node_modules/playwright-core/index.mjs";

const [url, ...rest] = process.argv.slice(2);
if (!url) {
  console.error("browse URL [--shot FILE.png] [--size 390x844] [--links]");
  process.exit(2);
}
const shot = rest.includes("--shot") ? rest[rest.indexOf("--shot") + 1] : undefined;
const [width, height] = (rest.includes("--size") ? rest[rest.indexOf("--size") + 1] : "1280x900").split("x").map(Number);
const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox", "--disable-dev-shm-usage"] });
try {
  const page = await browser.newPage({ viewport: { width, height }, isMobile: width < 600, hasTouch: width < 600 });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
  const answer = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
  await page.waitForLoadState("networkidle", { timeout: 6_000 }).catch(() => {});
  console.log(`${answer?.status() ?? ""} ${page.url()}\n${await page.title()}\n`);
  console.log((await page.locator("body").innerText()).replace(/\n{3,}/g, "\n\n").slice(0, 9_000));
  if (rest.includes("--links")) {
    const links = await page.locator("a[href]").evaluateAll((all) => [...new Map(all.map((one) => [one.href, one.innerText.trim().slice(0, 80)]))].slice(0, 80));
    console.log(`\nLinks:\n${links.map(([href, text]) => `${text} ${href}`).join("\n")}`);
  }
  if (shot) await page.screenshot({ path: shot, fullPage: true });
  if (errors.length) console.log(`\nErrors in the page:\n${[...new Set(errors)].slice(0, 10).join("\n")}`);
} catch (error) {
  console.error(error.message.split("\n")[0]);
  process.exitCode = 1;
} finally {
  await browser.close();
}
