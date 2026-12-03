// Shared helpers for filming the LOCAL Orkora demo (never production).
const { createRequire } = require("node:module");
const fs = require("node:fs");
const path = require("node:path");
const toolRequire = require;
const { chromium } = toolRequire("playwright");

const BASE = "http://localhost:3100";
const API = "http://localhost:4100";
const VIEWPORT = { width: 1600, height: 900 };
const OWNER_EMAIL = "adaeze@lumencollective.example";

// The demo owner's password is read from the repo's own seed file at run time,
// so it is never copied into these scripts.
function seedPassword() {
  const src = fs.readFileSync("C:/dev/orkora/apps/api/prisma/seed.ts", "utf8");
  const m = src.match(/argon2\.hash\(\s*['"]([^'"]+)['"]/);
  if (!m) throw new Error("could not find the demo password in seed.ts");
  return m[1];
}

async function launch({ headless = true, viewport = VIEWPORT } = {}) {
  const attempts = [{ channel: "msedge" }, { channel: "chrome" }, {}];
  let lastErr;
  for (const extra of attempts) {
    try {
      const browser = await chromium.launch({ headless, ...extra });
      const context = await browser.newContext({ viewport, deviceScaleFactor: 1, locale: "en-NG", timezoneId: "Africa/Lagos" });
      return { browser, context };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

async function login(page) {
  await page.goto(`${BASE}/login`, { waitUntil: "networkidle" });
  await page.locator('input[type="email"]').first().fill(OWNER_EMAIL);
  await page.locator('input[type="password"]').first().fill(seedPassword());
  await page.locator('button[type="submit"]').first().click();
  await page.waitForURL((u) => u.pathname.startsWith("/dashboard"), { timeout: 60000 });
  await page.waitForLoadState("networkidle");
}

async function settle(page, ms = 900) {
  try { await page.waitForLoadState("networkidle", { timeout: 20000 }); } catch {}
  await page.waitForTimeout(ms);
}

module.exports = { chromium, BASE, API, VIEWPORT, OWNER_EMAIL, launch, login, settle, seedPassword };
