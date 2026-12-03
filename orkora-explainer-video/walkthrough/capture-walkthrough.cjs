// Captures the NEW stills for the walk-through videos from the LOCAL demo.
// The rest of the scenes reuse ../pipeline/frames from the onboarding video.
//   node capture-walkthrough.cjs              -> all walk-through frames
//   node capture-walkthrough.cjs w-live       -> only frames whose name starts with w-live
// Needs: the video database seeded (seed-demo.cjs, then seed-walkthrough.cjs)
// and both local servers running (node ../pipeline/launch.mjs api / web).
const fs = require("node:fs");
const path = require("node:path");
const { execSync } = require("node:child_process");
const { chromium, BASE, API, login, settle } = require("../pipeline/lib.cjs");

const OUT = path.join(__dirname, "frames");
fs.mkdirSync(OUT, { recursive: true });
const DESKTOP = { width: 1600, height: 900 };
const PHONE = { width: 430, height: 720 };
const TICKET = "LCSCHDNM26"; // Chidinma's ticket, made by seed-walkthrough.cjs

const sql = (q) => execSync(`docker exec orkora-postgres psql -U orkora -d orkora_video -Atc "${q.replace(/"/g, '\\"')}"`, { encoding: "utf8" }).trim();
const eventId = async (code) => (await (await fetch(`${API}/v1/events/by-code/${code}`)).json()).id;
const setStatus = (s) => sql(`update events set status = '${s}' where code = 'LCS2026'`);
const story = (on) => sql(`update events set story_published_at = ${on ? "now()" : "null"} where code = 'LCS2026'`);

// Production addresses instead of localhost, no dev overlays, no install
// prompt, nothing focused.
async function polish(page) {
  await page.evaluate(() => {
    const swap = (t) => t.replace(/https?:\/\/localhost:3100/g, "https://orkora.events").replace(/localhost:3100/g, "orkora.events");
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const n of nodes) if (n.nodeValue.includes("localhost:3100")) n.nodeValue = swap(n.nodeValue);
    document.querySelectorAll("nextjs-portal, [data-nextjs-toast]").forEach((el) => el.remove());
    for (const el of [...document.querySelectorAll("div, section, aside")]) {
      const t = el.textContent || "";
      if (el.children.length < 12 && /Add Orkora to your home screen|Jump Back in Faster|Install Orkora/.test(t) && t.length < 400) el.remove();
    }
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  });
}

async function shot(page, name, { keepFocus = false } = {}) {
  if (!keepFocus) await polish(page);
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: false });
  console.log("captured", name);
}

async function go(page, url, ms = 1500) {
  await page.goto(BASE + url, { waitUntil: "domcontentloaded" });
  await settle(page, ms);
}

// Scroll so the first element whose text starts with `text` sits `top` px from the top.
async function scrollToText(page, selector, text, top = 90) {
  await page.evaluate(({ selector, text, top }) => {
    const el = [...document.querySelectorAll(selector)].find((e) => e.textContent.trim().toLowerCase().startsWith(text.toLowerCase()));
    if (!el) throw new Error(`no ${selector} starting with "${text}"`);
    document.documentElement.style.scrollBehavior = "auto";
    const scroller = [...document.querySelectorAll("main, div")].find((d) => d.scrollHeight > d.clientHeight + 40 && /(auto|scroll)/.test(getComputedStyle(d).overflowY) && d.contains(el));
    const y = el.getBoundingClientRect().top;
    if (scroller) scroller.scrollBy(0, y - top); else window.scrollBy(0, y - top);
  }, { selector, text, top });
  await page.waitForTimeout(700);
}

async function newContext(browser, { viewport = DESKTOP, phone = false, extra = {} } = {}) {
  return browser.newContext({
    viewport, deviceScaleFactor: 2, locale: "en-NG", timezoneId: "Africa/Lagos",
    extraHTTPHeaders: { "Cache-Control": "no-cache", Pragma: "no-cache" },
    ...(phone ? { isMobile: true, hasTouch: true, userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36" } : {}),
    ...extra,
  });
}

async function launch(args = []) {
  for (const extra of [{ channel: "msedge" }, { channel: "chrome" }, {}]) {
    try { return await chromium.launch({ headless: true, ...extra, args }); } catch (e) { console.warn("launch failed", extra.channel || "bundled"); }
  }
  throw new Error("no browser could be launched");
}

(async () => {
  const only = process.argv.slice(2);
  const want = (id) => only.length === 0 || only.some((p) => id.startsWith(p));
  const wantAny = (...ids) => ids.some(want);
  const E = await eventId("LCS2026");
  const browser = await launch();

  try {
    // ---------- before the day ----------
    if (wantAny("w-story-phone", "w-share-card", "w-brand-follow-phone")) {
      setStatus("published");
      const ctx = await newContext(browser, { viewport: PHONE, phone: true });
      const ph = await ctx.newPage();
      if (want("w-story-phone")) {
        story(true);
        await go(ph, "/e/LCS2026", 2400);
        await shot(ph, "w-story-phone");
        story(false);
      }
      if (want("w-share-card")) {
        await go(ph, `/t/${TICKET}`, 2200);
        await scrollToText(ph, "h2", "You are in. Share it.", 40);
        await shot(ph, "w-share-card");
      }
      if (want("w-brand-follow-phone")) {
        await go(ph, "/o/lumen", 2000);
        await scrollToText(ph, "h2", "Stay in the World", 200);
        await ph.locator('input[type="email"]').last().fill("chidinma.obi@mail.example").catch(() => {});
        await shot(ph, "w-brand-follow-phone", { keepFocus: true });
      }
      await ctx.close();
    }

    // ---------- Saturday: the event is live ----------
    setStatus("live");

    if (want("w-checkin")) {
      // Turn one unscanned summit ticket's QR into a looping camera feed.
      const code = sql(`select t.code from tickets t join registrations r on r.id=t.registration_id join events e on e.id=r.event_id where e.code='LCS2026' and t.checked_in_at is null and t.code <> '${TICKET}' order by t.code limit 1`);
      const tctx = await newContext(browser, { viewport: { width: 700, height: 1000 } });
      const tp = await tctx.newPage();
      await go(tp, "/t/" + code, 1500);
      const qrPng = path.join(__dirname, "work-qr.png");
      const qr = tp.locator("svg").filter({ has: tp.locator("path") });
      const widths = await qr.evaluateAll((els) => els.map((e) => e.getBoundingClientRect().width));
      await qr.nth(widths.indexOf(Math.max(...widths))).screenshot({ path: qrPng });
      await tctx.close();
      const feed = path.join(__dirname, "work-qr.mjpeg");
      execSync(`ffmpeg -y -loglevel error -loop 1 -i "${qrPng}" -vf "scale=330:330:flags=lanczos,pad=1280:720:(ow-iw)/2:(oh-ih)/2:color=white" -t 3 -r 10 -pix_fmt yuvj420p -q:v 3 "${feed}"`);
      const cam = await launch(["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--use-file-for-fake-video-capture=" + feed]);
      const cctx = await cam.newContext({ viewport: DESKTOP, deviceScaleFactor: 2, locale: "en-NG", timezoneId: "Africa/Lagos", permissions: ["camera"] });
      const c = await cctx.newPage();
      await login(c);
      await go(c, `/dashboard/events/${E}/checkin`, 1600);
      await c.evaluate(() => { document.documentElement.style.zoom = "0.8"; });
      await c.waitForTimeout(600);
      await c.locator("button", { hasText: "Start scanner" }).evaluate((el) => el.click());
      await c.waitForFunction(() => !document.body.innerText.includes("Waiting for a scan"), null, { timeout: 25000, polling: 50 }).catch(() => console.warn("scan did not register in time"));
      await shot(c, "w-checkin", { keepFocus: true });
      await cam.close();
    }

    if (wantAny("w-live-room", "w-live-poll", "w-live-qa", "w-live-spotlight", "w-feedback", "w-watch")) {
      const ctx = await newContext(browser, { viewport: PHONE, phone: true });
      const ph = await ctx.newPage();
      if (wantAny("w-live-room", "w-live-poll", "w-live-qa", "w-live-spotlight")) {
        await go(ph, `/e/LCS2026/live?t=${TICKET}`, 3000);
        await ph.waitForFunction(() => document.body.innerText.includes("What are you building next?"), null, { timeout: 20000 }).catch(() => console.warn("poll not loaded"));
        await polish(ph);
        if (want("w-live-spotlight")) { await scrollToText(ph, "p", "On screen now", 110); await shot(ph, "w-live-spotlight"); }
        if (want("w-live-room")) {
          // The room as she opens it: title, live count and the chat.
          await ph.evaluate(() => {
            const sp = [...document.querySelectorAll("section")].find((s) => s.textContent.includes("On screen now"));
            if (sp) sp.style.display = "none";
            window.scrollTo(0, 0);
          });
          await ph.waitForTimeout(600);
          await shot(ph, "w-live-room");
          await ph.evaluate(() => { const sp = [...document.querySelectorAll("section")].find((s) => s.textContent.includes("On screen now")); if (sp) sp.style.display = ""; });
        }
        if (want("w-live-qa")) {
          await ph.locator('input[type="checkbox"]').first().check().catch(() => {});
          await scrollToText(ph, "h2", "Questions", 60);
          await shot(ph, "w-live-qa", { keepFocus: true });
        }
        if (want("w-live-poll")) { await scrollToText(ph, "h2", "Polls", 60); await shot(ph, "w-live-poll"); }
      }
      if (want("w-feedback")) {
        await go(ph, "/e/LCS2026", 2200);
        await scrollToText(ph, "h2", "Share Your Feedback", 40);
        // Five stars, a 9, and a comment, as Chidinma leaves.
        await ph.evaluate(() => {
          const h = [...document.querySelectorAll("h2")].find((e) => e.textContent.trim() === "Share Your Feedback");
          const form = h.closest("section, form, div");
          const stars = [...form.querySelectorAll("button")].filter((b) => b.querySelector("svg") && !b.textContent.trim());
          if (stars[4]) stars[4].click();
          const nine = [...form.querySelectorAll("button")].find((b) => b.textContent.trim() === "9");
          if (nine) nine.click();
        });
        const ta = ph.locator('textarea[placeholder^="What worked"]');
        await ta.fill("The pricing workshop changed how I quote. Thank you!").catch(() => {});
        await ph.waitForTimeout(500);
        await scrollToText(ph, "h2", "Share Your Feedback", 40);
        await shot(ph, "w-feedback", { keepFocus: true });
      }
      if (want("w-watch")) { await go(ph, "/e/LCS2026/watch", 2200); await shot(ph, "w-watch"); }
      await ctx.close();
    }

    // ---------- organiser ----------
    if (wantAny("w-live-control-qa", "w-campaign-pdf", "w-feedback-results", "w-brand-follow")) {
      const ctx = await newContext(browser);
      const p = await ctx.newPage();
      await login(p);
      if (want("w-live-control-qa")) {
        await go(p, `/dashboard/events/${E}/live`, 2500);
        await scrollToText(p, "h2", "Q&A Moderation", 90);
        await shot(p, "w-live-control-qa");
      }
      if (want("w-campaign-pdf")) {
        const id = sql("select id from campaigns where name like '[walkthrough]%' order by created_at desc limit 1");
        await go(p, `/dashboard/campaigns/${id}`, 2500);
        await scrollToText(p, "div", "Document", 260).catch(() => {});
        await shot(p, "w-campaign-pdf");
      }
      if (want("w-feedback-results")) { await go(p, `/dashboard/events/${E}/feedback`, 2500); await shot(p, "w-feedback-results"); }
      if (want("w-brand-follow")) {
        await go(p, "/o/lumen", 2200);
        await scrollToText(p, "h2", "Stay in the World", 260);
        await shot(p, "w-brand-follow");
      }
      await ctx.close();
    }
  } finally {
    setStatus("published");
    story(false);
    await browser.close();
  }
  console.log("done");
})().catch((e) => { console.error(e); process.exit(1); });
