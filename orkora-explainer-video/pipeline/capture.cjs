// Captures every still for the Orkora onboarding video from the LOCAL demo.
//   node capture.cjs              -> all scenes
//   node capture.cjs 14 15 16     -> only scenes whose id starts with these
const fs = require("node:fs");
const path = require("node:path");
const { execSync } = require("node:child_process");
const { chromium, BASE, API, login, settle } = require("./lib.cjs");

const OUT = path.join(__dirname, "frames");
fs.mkdirSync(OUT, { recursive: true });
const DESKTOP = { width: 1600, height: 900 };
const PHONE = { width: 430, height: 720 };
const ATTENDEE = { name: "Chidinma Obi", email: "chidinma.obi@mail.example" };
const VIP_GUEST = { name: "Babajide Salako", email: "babajide.salako@mail.example" };

const sql = (q) => execSync(`docker exec orkora-postgres psql -U orkora -d orkora_video -Atc "${q.replace(/"/g, '\\"')}"`, { encoding: "utf8" }).trim();
const eventId = async (code) => (await (await fetch(`${API}/v1/events/by-code/${code}`)).json()).id;

// What production would show in place of the local address.
async function polish(page) {
  await page.evaluate(() => {
    const swap = (t) => t.replace(/https?:\/\/localhost:3100/g, "https://orkora.events").replace(/localhost:3100/g, "orkora.events");
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const n of nodes) if (n.nodeValue.includes("localhost:3100")) n.nodeValue = swap(n.nodeValue);
    document.querySelectorAll("input, textarea").forEach((el) => { if (el.value && el.value.includes("localhost:3100")) el.value = swap(el.value); });
    document.querySelectorAll("nextjs-portal, [data-nextjs-toast]").forEach((el) => el.remove());
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  });
}

async function shot(page, id, { keepFocus = false } = {}) {
  if (!keepFocus) await polish(page);
  await page.waitForTimeout(350);
  await page.screenshot({ path: path.join(OUT, `${id}.png`), fullPage: false });
  console.log("captured", id);
}

async function go(page, url, ms = 1300) {
  await page.goto(BASE + url, { waitUntil: "domcontentloaded" });
  await settle(page, ms);
}

// Scrolls so the first element matching the text sits `top` pixels from the top.
async function scrollToText(page, selector, text, top = 96) {
  await page.evaluate(({ selector, text, top }) => {
    const el = [...document.querySelectorAll(selector)].find((e) => e.textContent.trim().startsWith(text));
    if (!el) throw new Error(`no ${selector} starting with "${text}"`);
    const scroller = [...document.querySelectorAll("main, div")].find((d) => d.scrollHeight > d.clientHeight + 40 && /(auto|scroll)/.test(getComputedStyle(d).overflowY) && d.contains(el));
    const y = el.getBoundingClientRect().top;
    if (scroller) scroller.scrollBy(0, y - top); else window.scrollBy(0, y - top);
  }, { selector, text, top });
  await page.waitForTimeout(700);
}

async function newContext(browser, { viewport = DESKTOP, tz = "Africa/Lagos", phone = false } = {}) {
  return browser.newContext({
    viewport, deviceScaleFactor: 2, locale: "en-NG", timezoneId: tz,
    // A hard refresh: the public pages cache event data for a while.
    extraHTTPHeaders: { "Cache-Control": "no-cache", Pragma: "no-cache" },
    ...(phone ? { isMobile: true, hasTouch: true, userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36" } : {}),
  });
}

(async () => {
  const only = process.argv.slice(2);
  const want = (id) => only.length === 0 || only.some((p) => id.startsWith(p));
  const wantAny = (...ids) => ids.some(want);

  const E = await eventId("LCS2026");
  const W = await eventId("SPRINT26");
  const story = (on) => sql(`update events set story_published_at = ${on ? "now()" : "null"} where code = 'LCS2026'`);
  story(false);

  let browser;
  for (const extra of [{ channel: "msedge" }, { channel: "chrome" }, {}]) {
    try { browser = await chromium.launch({ headless: true, ...extra }); break; } catch (e) { console.warn("launch failed", extra.channel || "bundled"); }
  }

  // ---------- public, desktop ----------
  const pubCtx = await newContext(browser);
  const pub = await pubCtx.newPage();
  if (want("02")) { await go(pub, "/", 1800); await shot(pub, "02-landing"); }
  if (want("04")) {
    await go(pub, "/signup");
    const inputs = pub.locator("form input");
    const n = await inputs.count();
    for (let i = 0; i < n; i++) {
      const el = inputs.nth(i);
      const type = await el.getAttribute("type");
      if (type === "email") await el.fill("adaeze@lumencollective.example");
      else if (type === "password") await el.fill("a-long-demo-passphrase");
      else if (type === "text" && i === 0) await el.fill("Adaeze Okafor");
    }
    await shot(pub, "04-signup");
  }
  if (want("09")) { await go(pub, "/e/LCS2026"); await scrollToText(pub, "h2", "Tickets", 150); await shot(pub, "09-tickets-left"); }
  if (want("13")) { await go(pub, "/e/LCS2026"); await shot(pub, "13-public-page"); }
  if (want("17")) {
    await go(pub, "/e/LCS2026/register");
    await pub.locator("button", { hasText: "Standard" }).first().click();
    await pub.locator('input[type="text"]').first().fill(ATTENDEE.name);
    await pub.locator('input[type="email"]').first().fill(ATTENDEE.email);
    await pub.waitForTimeout(900);
    await shot(pub, "17-fee-summary");
  }
  if (want("20")) { await go(pub, "/o/lumen", 1800); await shot(pub, "20-brand-home"); }
  if (want("20b")) { await go(pub, "/o/lumen", 1800); await scrollToText(pub, "h2", "Upcoming", 70); await shot(pub, "20b-brand-events"); }
  if (wantAny("18", "19")) {
    story(true);
    await go(pub, "/e/LCS2026", 2200);
    if (want("18")) await shot(pub, "18-story-hero");
    if (want("19")) {
      await pub.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight * 0.34));
      await pub.waitForTimeout(1200);
      await shot(pub, "19-story-scroll");
      await pub.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight * 0.58));
      await pub.waitForTimeout(1200);
      await shot(pub, "19b-story-agenda");
    }
    story(false);
  }
  await pubCtx.close();

  // ---------- the guest's phone ----------
  if (wantAny("14", "15", "16", "22")) {
    const ctx = await newContext(browser, { viewport: PHONE, phone: true });
    const ph = await ctx.newPage();
    if (wantAny("14", "15", "16")) {
      sql(`delete from checkins where ticket_id in (select t.id from tickets t join registrations r on r.id=t.registration_id join users u on u.id=r.user_id where u.email='${ATTENDEE.email}')`);
      sql(`delete from tickets where registration_id in (select r.id from registrations r join users u on u.id=r.user_id where u.email='${ATTENDEE.email}')`);
      sql(`delete from registrations where user_id in (select id from users where email='${ATTENDEE.email}')`);
      sql(`update ticket_tiers set quantity_sold = 52 where name = 'Community RSVP'`);
      await go(ph, "/e/LCS2026/register");
      await ph.locator("button", { hasText: "Community RSVP" }).first().click();
      await ph.locator('input[type="text"]').first().fill(ATTENDEE.name);
      await ph.locator('input[type="email"]').first().fill(ATTENDEE.email);
      await ph.evaluate(() => window.scrollTo(0, 0));
      if (want("14")) {
        await ph.evaluate(() => {
          document.activeElement && document.activeElement.blur();
          document.documentElement.style.scrollBehavior = "auto";
          const first = document.querySelector("h1") || document.body.firstElementChild;
          first.scrollIntoView({ block: "start" });
          for (let el = first.parentElement; el; el = el.parentElement) el.scrollTop = 0;
          window.scrollTo(0, 0);
        });
        await ph.waitForTimeout(600);
        await ph.screenshot({ path: path.join(OUT, "14-register-phone.png"), fullPage: false });
        console.log("captured 14-register-phone");
        await ph.evaluate(() => { const el = [...document.querySelectorAll("input")].find((i) => i.type === "text"); window.scrollBy(0, el.getBoundingClientRect().top - 250); });
        await ph.waitForTimeout(500);
        await shot(ph, "14b-details-phone");
      }
      await ph.locator('input[placeholder="Where do you make things?"]').fill("Paperboat Design");
      await ph.locator("select").nth(0).selectOption({ label: "Designer" });
      await ph.locator("select").nth(1).selectOption({ label: "Vegetarian" });
      await ph.locator('input[type="checkbox"]').first().evaluate((el) => el.click());
      await ph.waitForTimeout(700);
      if (want("15")) {
        await ph.evaluate(() => { const el = document.querySelector('input[placeholder="Where do you make things?"]'); window.scrollBy(0, el.getBoundingClientRect().top - 120); });
        await ph.waitForTimeout(500);
        await shot(ph, "15-questions-phone");
      }
      if (want("16")) {
        await ph.locator("button", { hasText: "Register 1 attendee" }).last().evaluate((el) => { el.scrollIntoView({ block: "center" }); el.click(); });
        await ph.waitForURL((u) => /\/(t|r)\//.test(u.pathname), { timeout: 45000 });
        await settle(ph, 1800);
        console.log("after register:", ph.url());
        await ph.evaluate(() => {
          const svgs = [...document.querySelectorAll("svg")].sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width);
          const card = svgs[0].closest("div");
          document.documentElement.style.scrollBehavior = "auto";
          svgs[0].scrollIntoView({ block: "center" });
        });
        await ph.waitForTimeout(600);
        await shot(ph, "16-ticket-phone");
      }
    }
    if (want("22")) {
      await go(ph, "/e/LCS2026/vip/goldclass-7kd9qs");
      await ph.locator('input[type="text"]').first().fill(VIP_GUEST.name);
      await ph.locator('input[type="email"]').first().fill(VIP_GUEST.email);
      await shot(ph, "22-vip-phone");
    }
    await ctx.close();
  }

  // ---------- organiser, dashboard overview (UTC: see the note in the report) ----------
  if (wantAny("03", "29")) {
    const ctx = await newContext(browser, { tz: "UTC" });
    const p = await ctx.newPage();
    await login(p);
    await settle(p, 2500);
    await p.evaluate(() => {
      const h = [...document.querySelectorAll("h2, h3, p, div")].find((e) => e.textContent.trim() === "Turn your page into a brand home");
      let el = h;
      for (let i = 0; i < 6 && el; i++) {
        const b = [...el.querySelectorAll("button")].find((x) => !x.textContent.trim());
        if (b) { b.click(); break; }
        el = el.parentElement;
      }
    });
    await p.waitForFunction(() => !document.body.innerText.includes("Loading your workspace"), null, { timeout: 15000 }).catch(() => {});
    await settle(p, 1200);
    if (want("03")) await shot(p, "03-dashboard");
    if (want("29")) { await scrollToText(p, "h2, h3", "Attendance analytics", 120).catch(() => {}); await shot(p, "29-dashboard-growth"); }
    await ctx.close();
  }

  // ---------- organiser ----------
  const orgIds = ["05", "06", "07", "08", "10", "11", "12", "21", "23", "24", "25", "26", "27", "28"];
  if (wantAny(...orgIds)) {
    const ctx = await newContext(browser);
    const p = await ctx.newPage();
    p.on("dialog", (d) => d.accept());
    await login(p);

    if (want("05")) { await go(p, "/dashboard/events"); await shot(p, "05-events"); }
    if (want("06")) {
      await go(p, "/dashboard/events/new");
      await p.fill('input[name="title"]', "Lagos Creators Summit 2026");
      await p.fill('textarea[name="description"]', "A full day of talks, workshops and good company for the people who make things in Lagos.");
      await p.selectOption('select[name="kind"]', "physical");
      await p.fill('input[name="capacity"]', "400");
      await p.fill('input[name="startAt"]', "2026-11-14T09:00");
      await p.fill('input[name="endAt"]', "2026-11-14T18:00");
      await p.selectOption('select[name="category"]', "arts-culture");
      await p.fill('input[name="city"]', "Lagos");
      await scrollToText(p, "label, span, div", "Event title", 150).catch(() => {});
      await shot(p, "06-create-event");
    }
    if (wantAny("07", "12")) {
      await go(p, `/dashboard/events/${E}`, 1800);
      await p.locator("button", { hasText: "Skip for now" }).click({ timeout: 2500 }).catch(() => {});
      await p.waitForTimeout(600);
      if (want("07")) await shot(p, "07-banner");
      if (want("12")) await shot(p, "12-publish-share");
    }
    const editor = async (heading, top, id) => {
      await go(p, `/dashboard/events/${E}`, 1800);
      await p.locator("button", { hasText: "Skip for now" }).click({ timeout: 2500 }).catch(() => {});
      await scrollToText(p, "h2, h3", heading, top);
      await shot(p, id);
    };
    if (want("08")) await editor("Ticket tiers", 120, "08-tiers");
    if (want("10")) await editor("Registration form", 110, "10-questions");
    if (want("11")) {
      await go(p, `/dashboard/events/${E}`, 1800);
      await p.locator("button", { hasText: "Skip for now" }).click({ timeout: 2500 }).catch(() => {});
      await p.evaluate(() => {
        const input = [...document.querySelectorAll("input")].find((i) => i.value.startsWith("Would you like to join the mentorship"));
        input.scrollIntoView({ block: "start" });
        const scroller = [...document.querySelectorAll("main, div")].find((d) => d.scrollHeight > d.clientHeight + 40 && /(auto|scroll)/.test(getComputedStyle(d).overflowY) && d.contains(input));
        (scroller || window).scrollBy(0, -170);
      });
      await p.waitForTimeout(700);
      await shot(p, "11-conditional");
    }
    if (want("21")) await editor("VIP express link", 300, "21-vip-link");
    if (want("23")) {
      const pickCode = () => sql("select t.code from tickets t join registrations r on r.id=t.registration_id join events e on e.id=r.event_id where e.code='SPRINT26' and t.checked_in_at is null order by t.code limit 1");
      // 1. Photograph a real ticket's QR and turn it into a looping camera feed.
      const qrCode = pickCode();
      const tctx = await newContext(browser, { viewport: { width: 700, height: 1000 } });
      const tp = await tctx.newPage();
      await go(tp, "/t/" + qrCode, 1500);
      const qrPng = path.join(__dirname, "work-qr.png");
      const qr = tp.locator("svg").filter({ has: tp.locator("path") });
      const boxes = await qr.evaluateAll((els) => els.map((e) => e.getBoundingClientRect().width));
      const idx = boxes.indexOf(Math.max(...boxes));
      await qr.nth(idx).screenshot({ path: qrPng });
      await tctx.close();
      const feed = path.join(__dirname, "work-qr.mjpeg");
      execSync('ffmpeg -y -loglevel error -loop 1 -i "' + qrPng + '" -vf "scale=330:330:flags=lanczos,pad=1280:720:(ow-iw)/2:(oh-ih)/2:color=white" -t 3 -r 10 -pix_fmt yuvj420p -q:v 3 "' + feed + '"');
      let cam;
      for (const extra of [{ channel: "msedge" }, { channel: "chrome" }]) {
        try {
          cam = await chromium.launch({ headless: true, ...extra, args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--use-file-for-fake-video-capture=" + feed] });
          break;
        } catch (e) {}
      }
      const cctx = await cam.newContext({ viewport: DESKTOP, deviceScaleFactor: 2, locale: "en-NG", timezoneId: "Africa/Lagos", permissions: ["camera"] });
      const c = await cctx.newPage();
      await login(c);
      await go(c, "/dashboard/events/" + W + "/checkin", 1600);
      await c.evaluate(() => { document.documentElement.style.zoom = "0.8"; });
      await c.waitForTimeout(600);
      await c.locator("button", { hasText: "Start scanner" }).evaluate((el) => el.click());
      await c.waitForFunction(() => !document.body.innerText.includes("Waiting for a scan"), null, { timeout: 25000, polling: 50 }).catch(() => console.warn("scan did not register in time"));
      await c.screenshot({ path: path.join(OUT, "23-checkin.png"), fullPage: false });
      const last = await c.evaluate(() => (document.body.innerText.match(/LAST SCAN[\s\S]{0,160}/i) || [""])[0]);
      console.log("scanned:", qrCode, "->", last.replace(/\n+/g, " | "));
      console.log("captured 23-checkin");
      // 2. No camera handy: type the short code instead.
      const typed = pickCode();
      const input = c.locator('input[placeholder="Ticket code"]');
      if (!(await input.isVisible().catch(() => false))) await c.locator("button, summary", { hasText: "Or enter a ticket code" }).first().click();
      await input.fill(typed);
      await c.evaluate(() => {
        const el = document.querySelector('input[placeholder="Ticket code"]');
        const scroller = [...document.querySelectorAll("main, div")].find((d) => d.scrollHeight > d.clientHeight + 40 && /(auto|scroll)/.test(getComputedStyle(d).overflowY) && d.contains(el));
        (scroller || window).scrollBy(0, el.getBoundingClientRect().top - 700);
      });
      await c.waitForTimeout(500);
      const r = await input.boundingBox();
      const clip = { width: 1120, height: 630 };
      clip.x = Math.max(0, Math.min(1600 - clip.width, r.x - 60));
      clip.y = Math.max(0, Math.min(900 - clip.height, r.y + r.height + 70 - clip.height));
      await c.screenshot({ path: path.join(OUT, "23b-checkin-code.png"), clip });
      console.log("captured 23b-checkin-code", JSON.stringify(clip));
      await cam.close();
    }
    if (want("24")) { await go(p, `/dashboard/events/${E}/registrations`, 2200); await shot(p, "24-registrations"); }
    if (want("25")) { await go(p, `/dashboard/events/${E}/analytics`, 2200); await shot(p, "25-analytics"); }
    if (want("26")) {
      await go(p, `/dashboard/events/${E}/discounts`, 1600);
      const code = p.locator("input").first();
      await code.fill("LAGOS10").catch(() => {});
      await shot(p, "26-discounts");
    }
    if (want("27")) {
      await go(p, "/dashboard/campaigns/new", 1800);
      await p.locator("select").first().selectOption({ label: "Lagos Creators Summit 2026" }).catch(async () => { await p.locator("select").first().selectOption({ index: 1 }); });
      await p.fill('input[placeholder="Sender name"]', "Lumen Collective");
      await p.fill('input[placeholder^="Campaign name"]', "One week to go");
      await p.fill('input[placeholder="Subject line"]', "One week to go. Here is your plan for the day");
      await p.fill('input[placeholder^="Preview text"]', "Doors at 9am, lunch is on us.");
      await p.fill("textarea", "Hello,\n\nLagos Creators Summit is one week away.\n\nDoors open at 9am on Saturday 14 November at The Foundry, Victoria Island. Bring your ticket QR code and an appetite: lunch is on us.\n\nSee you in the room,\nLumen Collective");
      await p.waitForTimeout(1200);
      await shot(p, "27-campaign");
    }
    if (want("28")) {
      await go(p, "/dashboard/settings", 1500);
      await p.locator("button", { hasText: /^Payments$/ }).click();
      await settle(p, 1500);
      await shot(p, "28-payments");
    }
    await ctx.close();
  }

  await browser.close();
  console.log("done");
})().catch((e) => { console.error(e); process.exit(1); });
