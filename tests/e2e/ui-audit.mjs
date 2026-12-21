// UI audit: every screen, for HR, a staff member and reception, at phone and desktop width.
// Fails on sideways scrolling, WCAG A/AA violations (axe-core) and browser errors.
// Requires the dev server with a fresh demo seed. Usage: node tests/e2e/ui-audit.mjs [--shots dir]
import { chromium } from "playwright";
import { readFileSync, mkdirSync } from "node:fs";
const BASE = process.env.E2E_BASE ?? "http://demo.localhost:3000";
const axeSource = readFileSync(new URL("../../node_modules/axe-core/axe.min.js", import.meta.url), "utf8");
const shots = process.argv.includes("--shots") ? process.argv[process.argv.indexOf("--shots") + 1] : null;
if (shots) mkdirSync(shots, { recursive: true });
const PERSONAS = [["hr", "tamlyn.hulley@demo.test"], ["staff", "pieter.paralegal@demo.test"], ["reception", "naledi.reception@demo.test"]];
const SIZES = [["phone", 390, 844], ["desktop", 1280, 900]];
const browser = await chromium.launch();
const problems = [];
let screens = 0;
for (const [who, email] of PERSONAS) for (const [size, width, height] of SIZES) {
  const ctx = await browser.newContext({ viewport: { width, height } });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(String(e.message)));
  page.on("console", m => { if (m.type() === "error" && !/favicon|Download the React DevTools/.test(m.text())) errors.push(m.text()); });
  await page.goto(`${BASE}/signin`);
  await audit(page, who, size, "Sign in", errors);
  await page.fill('input[name="email"]', email); await page.click('button:has-text("Sign in (dev)")');
  await page.waitForSelector("nav button", { timeout: 30000, state: "attached" });
  const pages = await page.$$eval("nav button", els => els.map(e => e.textContent.trim().replace(/\d+$/, "").trim()));
  for (const name of pages) {
    // On a phone the menu may be behind a toggle.
    const toggle = page.locator("button.menutoggle");
    if (await toggle.count() && await toggle.isVisible() && !(await page.locator("nav button").first().isVisible())) await toggle.click();
    await page.locator("nav button", { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`) }).first().click();
    await page.waitForTimeout(700);
    await audit(page, who, size, name, errors);
  }
  await ctx.close();
}
async function audit(page, who, size, name, errors) {
  screens++;
  const tag = `${who}/${size}/${name}`;
  const overflow = await page.evaluate(() => {
    const w = document.documentElement.clientWidth;
    const wide = [...document.querySelectorAll("body *")].filter(e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.right > w + 2 && !e.closest(".tablewrap,.mvr-calendar-scroll,[data-scroll-x]"); })
      .map(e => `${e.tagName.toLowerCase()}${e.className && typeof e.className === "string" ? "." + e.className.trim().split(/\s+/).join(".") : ""}`);
    return { page: document.documentElement.scrollWidth > w + 2, wide: [...new Set(wide)].slice(0, 6) };
  });
  if (overflow.page) problems.push(`${tag}: scrolls sideways (${overflow.wide.join(", ") || "unknown element"})`);
  await page.evaluate(axeSource);
  const res = await page.evaluate(() => window.axe.run(document, { runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] }));
  for (const v of res.violations) problems.push(`${tag}: a11y ${v.id} (${v.impact}) ×${v.nodes.length} e.g. ${v.nodes[0].target.join(" ").slice(0, 90)}`);
  for (const e of errors.splice(0)) problems.push(`${tag}: browser error ${e.slice(0, 140)}`);
  if (shots) await page.screenshot({ path: `${shots}/${who}-${size}-${name.replace(/\W+/g, "_")}.png`, fullPage: true });
}
await browser.close();
const byRule = {};
for (const p of problems) { const k = p.split(": ")[1].split(" ×")[0].split(" (")[0]; byRule[k] = (byRule[k] ?? 0) + 1; }
if (process.argv.includes("--summary")) console.log(Object.entries(byRule).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n}\t${k}`).join("\n"));
else for (const p of problems) console.log("✗ " + p);
console.log(problems.length ? `${problems.length} problem(s) on ${screens} screens` : `UI audit clean on ${screens} screens`);
process.exit(problems.length ? 1 : 0);
