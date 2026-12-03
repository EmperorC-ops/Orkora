// Seeds the ISOLATED video database (orkora_video) with a fictional organiser,
// "Lumen Collective". Every person, email and phone-free detail here is made
// up. Safe to re-run: it wipes the demo data and rebuilds it.
//
//   DATABASE_URL=postgresql://orkora:orkora@localhost:5432/orkora_video node seed-demo.cjs
const { createRequire } = require("node:module");
const crypto = require("node:crypto");
const apiRequire = createRequire("C:/dev/orkora/apps/api/package.json");
const { PrismaClient } = apiRequire("@prisma/client");

if (!/orkora_video/.test(process.env.DATABASE_URL || "")) {
  console.error("Refusing to run: DATABASE_URL must point at the orkora_video database.");
  process.exit(2);
}

const prisma = new PrismaClient();
const WEB = "http://localhost:3100";
const SEED_OWNER_EMAIL = "owner@demo.orkora.events";
const OWNER_EMAIL = "adaeze@lumencollective.example";

// ---- deterministic randomness, so re-runs film identically ----
let seed = 20261114;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const ticketCode = () => Array.from({ length: 10 }, () => CODE_ALPHABET[Math.floor(rnd() * CODE_ALPHABET.length)]).join("");

const FIRST = ["Adaeze","Tunde","Chiamaka","Ifeanyi","Folake","Emeka","Zainab","Kelechi","Amara","Segun","Ngozi","Damilola","Halima","Obinna","Temitayo","Uche","Bisi","Chinedu","Yetunde","Ikenna","Fatima","Kunle","Ebele","Babajide","Nkechi","Sola","Aisha","Chukwudi","Morenike","Ejiro","Tobi","Ogechi","Musa","Ronke","Dapo","Chidinma","Ibrahim","Kemi","Nnamdi","Simi"];
const LAST = ["Okafor","Adeyemi","Nwosu","Balogun","Eze","Ogunleye","Bello","Okonkwo","Adebayo","Uzor","Lawal","Onyeka","Afolabi","Danjuma","Chukwu","Olatunji","Nnadi","Yusuf","Akinola","Ibekwe","Oyelaran","Abubakar","Emenike","Salako","Udoka"];
const COMPANIES = ["Studio Ọ̀nà","Pixel Harbour","Kola & Co.","Third Mainland Films","Bright Loom","Freelance","Ember Audio","Paperboat Design","Savannah Labs","Indigo Press","Northstar Media","Freelance","Harmattan Studio","Blue Gecko","Tide Creative"];
const ROLES = ["Designer","Filmmaker","Writer","Developer","Musician","Photographer","Other"];
const DIETS = ["No preference","Vegetarian","Halal","No nuts"];

function people(n) {
  const out = new Map();
  while (out.size < n) {
    const f = pick(FIRST), l = pick(LAST);
    const email = `${f}.${l}`.toLowerCase() + "@mail.example";
    if (!out.has(email)) out.set(email, { email, fullName: `${f} ${l}` });
  }
  return [...out.values()];
}

const daysFromNow = (d, h = 9, m = 0) => {
  const t = new Date();
  t.setUTCDate(t.getUTCDate() + d);
  t.setUTCHours(h - 1, m, 0, 0); // Lagos is UTC+1
  return t;
};
// The summit is fixed on Saturday 14 November 2026, 09:00 to 18:00 Lagos time.
const SUMMIT_START = new Date("2026-11-14T08:00:00.000Z");
const SUMMIT_END = new Date("2026-11-14T17:00:00.000Z");

const REGISTRATION_FIELDS = [
  { id: "company", label: "Company or brand", type: "short_text", required: false, placeholder: "Where do you make things?", maxLength: 80 },
  { id: "role", label: "What best describes you?", type: "select", required: true, options: ROLES },
  { id: "dietary", label: "Any dietary needs?", type: "select", required: false, options: DIETS },
  { id: "mentorship", label: "Would you like to join the mentorship programme?", type: "checkbox", required: false },
  {
    id: "mentorship_link",
    label: "You are in. Join the mentorship WhatsApp group",
    type: "info",
    required: false,
    helpText: "Tap to join before the summit: https://chat.whatsapp.com/lumen-mentorship",
    showIf: { fieldId: "mentorship", equals: "yes" },
  },
];

const STORY_BLOCKS = [
  { id: "b-hero", type: "hero", hidden: false, data: { mediaUrl: `${WEB}/demo-video/summit.jpg`, mediaType: "image", headline: "One day. One room. Everyone who makes things.", subheadline: "Lagos Creators Summit returns for a full day of talks, workshops and the conversations that change what you build next.", dateCityLine: "Saturday 14 November 2026 · Victoria Island, Lagos", ctaPrimaryText: "Get tickets", ctaSecondaryText: "Add to calendar" } },
  { id: "b-editorial", type: "editorial", hidden: false, data: { body: "You have been building alone for long enough. For one Saturday, four hundred designers, filmmakers, writers and developers share a room, a stage and a very long lunch table.\n\nCome for the talks. Stay for the person you meet in the queue for jollof who turns out to be your next collaborator.", pullQuote: null, imageUrl: `${WEB}/demo-video/workshop.jpg` } },
  { id: "b-quote", type: "pullQuote", hidden: false, data: { quote: "I came for one talk and left with a co-founder.", attribution: "Tunde A., filmmaker, 2025 guest" } },
  { id: "b-cast", type: "cast", hidden: false, data: { variant: "grid", columns: 3, useEventSpeakers: true, people: [] } },
  { id: "b-agenda", type: "agenda", hidden: false, data: { heading: "How the day runs" } },
  { id: "b-tickets", type: "tickets", hidden: false, data: { heading: "Choose your seat" } },
  { id: "b-faq", type: "faq", hidden: false, data: { heading: "Good to know", items: [
    { q: "Is lunch included?", a: "Yes. Every ticket includes lunch, and we cater for the dietary needs you share when you register." },
    { q: "Can I come on my own?", a: "Most guests do. The day is built around meeting people." },
    { q: "Will talks be recorded?", a: "Main stage talks are recorded and sent to every ticket holder after the summit." },
  ] } },
  { id: "b-location", type: "location", hidden: false, data: { address: "The Foundry, 14 Admiralty Way, Victoria Island, Lagos", mapEmbedUrl: null, approximate: false } },
];

async function makeEvent(orgId, e) {
  const ev = await prisma.event.create({
    data: {
      organizationId: orgId, code: e.code, slug: e.slug, title: e.title, description: e.description,
      kind: e.kind, startAt: e.startAt, endAt: e.endAt, timezone: "Africa/Lagos", capacity: e.capacity,
      bannerUrl: e.bannerUrl, status: e.status, category: e.category, city: "Lagos",
      registrationFields: e.registrationFields ?? [], vipToken: e.vipToken ?? null,
      storyBlocks: e.storyBlocks ?? [], storyTemplate: e.storyTemplate ?? "classic", storyPublishedAt: null,
      platformFeeBps: e.feeBps ?? 0, platformFeeFlatMinor: e.feeFlat ?? 0,
      platformFeeFlatCurrency: e.feeFlat ? "NGN" : null, platformFeePassOn: e.passOn ?? false,
    },
  });
  const tiers = [];
  for (const [i, t] of e.tiers.entries()) {
    tiers.push(await prisma.ticketTier.create({
      data: { eventId: ev.id, name: t.name, description: t.description, priceMinor: BigInt(t.price * 100), currency: "NGN", quantityTotal: t.qty, quantitySold: t.sold, position: i, maxPerOrder: t.maxPerOrder ?? 4 },
    }));
  }
  return { ev, tiers, spec: e };
}

async function register({ ev, tiers, spec }, users, opts = {}) {
  let cursor = 0;
  const windowDays = opts.windowDays ?? 38;
  for (const [ti, tier] of tiers.entries()) {
    const sold = spec.tiers[ti].sold;
    for (let i = 0; i < sold; i++) {
      const u = users[cursor++];
      // Registrations gather pace towards today, which makes a believable growth curve.
      let createdAt;
      if (opts.from && opts.to) {
        // Weighted towards the end of the window: sign-ups quicken as the date nears.
        const f = 1 - Math.pow(rnd(), 1.6);
        createdAt = new Date(opts.from.getTime() + f * (opts.to.getTime() - opts.from.getTime()));
      } else {
        const age = Math.pow(rnd(), 1.8) * windowDays;
        createdAt = new Date(Date.now() - age * 86400000 - rnd() * 3600000);
      }
      const wantsMentorship = rnd() < 0.35;
      const formResponses = spec.registrationFields?.length
        ? { company: pick(COMPANIES), role: pick(ROLES), dietary: pick(DIETS), ...(wantsMentorship ? { mentorship: "yes" } : {}) }
        : {};
      const isVip = Boolean(opts.vipEvery) && ti === tiers.length - 1 && i % opts.vipEvery === 0;
      const checkedIn = opts.checkedIn ? i < Math.round(sold * opts.checkedIn) : false;
      const reg = await prisma.registration.create({
        data: { eventId: ev.id, userId: u.id, status: checkedIn ? "checked_in" : "confirmed", formResponses, isVip, createdAt },
      });
      let orderId = null;
      const price = Number(tier.priceMinor);
      if (price > 0) {
        const fee = spec.passOn ? Math.round(price * (spec.feeBps / 10000)) + (spec.feeFlat ?? 0) : 0;
        const order = await prisma.order.create({
          data: {
            eventId: ev.id, userId: u.id, registrationId: reg.id,
            subtotalMinor: BigInt(price), feesMinor: BigInt(fee), totalMinor: BigInt(price + fee),
            currency: "NGN", status: "paid", provider: "paystack",
            providerRef: "demo_" + crypto.createHash("sha1").update(reg.id).digest("hex").slice(0, 16),
            createdAt, paidAt: new Date(createdAt.getTime() + 90000),
            items: { create: [{ tierId: tier.id, quantity: 1, unitPriceMinor: BigInt(price) }] },
          },
        });
        orderId = order.id;
      }
      const scannedAt = checkedIn ? (opts.scannedAt ? new Date(opts.scannedAt.getTime() + rnd() * 50 * 60000) : new Date(Date.now() - rnd() * 100 * 60000)) : null;
      const ticket = await prisma.ticket.create({
        data: {
          registrationId: reg.id, tierId: tier.id, orderId, code: ticketCode(),
          holderName: u.fullName, holderEmail: u.email, status: checkedIn ? "checked_in" : "issued", issuedAt: createdAt,
          checkedInAt: scannedAt,
        },
      });
      if (checkedIn) {
        await prisma.$executeRawUnsafe("insert into checkins (ticket_id, scanned_by, scanned_at) values ($1::uuid, $2::uuid, $3::timestamptz)", ticket.id, opts.scannedBy, scannedAt.toISOString());
      }
    }
  }
}

async function main() {
  const owner = await prisma.user.findFirst({ where: { email: { in: [OWNER_EMAIL, SEED_OWNER_EMAIL] } } });
  if (!owner) throw new Error("Run the repo's own seed first: the demo owner is missing.");
  const membership = await prisma.membership.findFirst({ where: { userId: owner.id } });
  const orgId = membership.organizationId;

  // ---- wipe previous demo content (isolated database only) ----
  await prisma.$executeRawUnsafe("TRUNCATE campaign_sends, campaigns, campaign_audiences, events CASCADE");
  await prisma.user.deleteMany({ where: { id: { not: owner.id } } });

  await prisma.user.update({ where: { id: owner.id }, data: { fullName: "Adaeze Okafor", email: OWNER_EMAIL } });
  await prisma.organization.update({
    where: { id: orgId },
    data: {
      slug: "lumen", name: "Lumen Collective", brandColor: "#6D28D9", brandAccent: "#F59E0B",
      logoUrl: `${WEB}/demo-video/logo.png`,
      tagline: "Gatherings for people who make things.",
      heroVariant: "editorial", heroMediaUrl: `${WEB}/demo-video/summit.jpg`, heroMediaType: "image",
      heroBio: "Lumen Collective brings Lagos's designers, filmmakers, writers and developers into the same room. Summits, rooftop sessions and small hands-on workshops, all year round.",
      socials: { instagram: "https://instagram.com/lumencollective", x: "https://x.com/lumencollective" },
      plan: "growth", countryCode: "NG",
    },
  });

  const pool = [];
  for (const p of people(230)) {
    pool.push(await prisma.user.create({ data: { email: p.email, fullName: p.fullName, emailVerified: true } }));
  }

  // ---- 1. The main event the video builds and sells ----
  const summit = await makeEvent(orgId, {
    code: "LCS2026", slug: "lagos-creators-summit-2026", title: "Lagos Creators Summit 2026",
    description: "A full day of talks, workshops and good company for the people who make things in Lagos. Designers, filmmakers, writers and developers, in one room.",
    kind: "physical", startAt: SUMMIT_START, endAt: SUMMIT_END, capacity: 400,
    bannerUrl: `${WEB}/demo-video/summit.jpg`, status: "published", category: "arts-culture",
    registrationFields: REGISTRATION_FIELDS, vipToken: "goldclass-7kd9qs",
    storyBlocks: STORY_BLOCKS, storyTemplate: "editorial",
    feeBps: 300, feeFlat: 10000, passOn: true,
    tiers: [
      { name: "Community RSVP", description: "Free entry to the main stage and the evening mixer.", price: 0, qty: 60, sold: 52, maxPerOrder: 1 },
      { name: "Standard", description: "All talks, one workshop of your choice, lunch included.", price: 15000, qty: 120, sold: 71 },
      { name: "VIP Front Row", description: "Front row seats, speakers' dinner and every workshop.", price: 45000, qty: 25, sold: 19 },
    ],
  });
  await register(summit, pool.slice(0, 142), { vipEvery: 3, from: new Date("2026-08-08T09:00:00Z"), to: new Date() });

  const track = await prisma.track.create({ data: { eventId: summit.ev.id, name: "Main stage", color: "#6D28D9" } });
  const studio = await prisma.track.create({ data: { eventId: summit.ev.id, name: "Studio", color: "#F59E0B" } });
  const at = (h, m = 0) => new Date(Date.UTC(2026, 10, 14, h - 1, m));
  await prisma.session.createMany({ data: [
    { eventId: summit.ev.id, trackId: track.id, title: "Doors, coffee and name badges", startAt: at(9), endAt: at(10) },
    { eventId: summit.ev.id, trackId: track.id, title: "Opening: making a living from making things", startAt: at(10), endAt: at(10, 45) },
    { eventId: summit.ev.id, trackId: studio.id, title: "Workshop: pricing your creative work", startAt: at(11), endAt: at(12, 30) },
    { eventId: summit.ev.id, trackId: track.id, title: "The long lunch", startAt: at(12, 30), endAt: at(14) },
    { eventId: summit.ev.id, trackId: track.id, title: "Panel: from Lagos to everywhere", startAt: at(14), endAt: at(15) },
    { eventId: summit.ev.id, trackId: studio.id, title: "Workshop: telling your story on camera", startAt: at(15, 15), endAt: at(16, 30) },
    { eventId: summit.ev.id, trackId: track.id, title: "Closing and evening mixer", startAt: at(17), endAt: at(18) },
  ] });
  await prisma.speaker.createMany({ data: [
    { eventId: summit.ev.id, fullName: "Folake Adeyemi", avatarUrl: `${WEB}/demo-video/folake.jpg`, title: "Creative director, Bright Loom", bio: "Builds brands for African founders." },
    { eventId: summit.ev.id, fullName: "Emeka Nwosu", avatarUrl: `${WEB}/demo-video/emeka.jpg`, title: "Filmmaker, Third Mainland Films", bio: "Documentaries about the cities we live in." },
    { eventId: summit.ev.id, fullName: "Zainab Bello", avatarUrl: `${WEB}/demo-video/zainab.jpg`, title: "Product designer, Savannah Labs", bio: "Designs tools people use every day." },
    { eventId: summit.ev.id, fullName: "Kelechi Eze", avatarUrl: `${WEB}/demo-video/kelechi.jpg`, title: "Writer and editor, Indigo Press", bio: "Publishes new Nigerian voices." },
    { eventId: summit.ev.id, fullName: "Segun Balogun", avatarUrl: `${WEB}/demo-video/segun.jpg`, title: "Producer, Ember Audio", bio: "Sound for film, stage and radio." },
    { eventId: summit.ev.id, fullName: "Amara Okonkwo", avatarUrl: `${WEB}/demo-video/amara.jpg`, title: "Founder, Paperboat Design", bio: "Teaches designers to run a business." },
  ] });
  await prisma.discountCode.createMany({ data: [
    { eventId: summit.ev.id, code: "EARLYBIRD", kind: "percent", value: 20, maxRedemptions: 50, timesRedeemed: 31, active: true },
    { eventId: summit.ev.id, code: "CREATOR5K", kind: "fixed", value: 500000, currency: "NGN", maxRedemptions: 100, timesRedeemed: 12, active: true },
  ] });

  // ---- 2. A workshop happening TODAY, for the check-in scene ----
  const now = new Date();
  const workshop = await makeEvent(orgId, {
    code: "SPRINT26", slug: "design-sprint-workshop", title: "Design Sprint Workshop",
    description: "A hands-on day: take one real problem from sketch to tested prototype.",
    kind: "physical", startAt: new Date(now.getTime() - 2 * 3600000), endAt: new Date(now.getTime() + 30 * 3600000), capacity: 40,
    bannerUrl: `${WEB}/demo-video/workshop.jpg`, status: "published", category: "education",
    tiers: [{ name: "Workshop seat", description: "Materials and lunch included.", price: 25000, qty: 40, sold: 28 }],
  });
  await register(workshop, pool.slice(142, 170), { checkedIn: 0.6, scannedBy: owner.id, from: new Date("2026-09-02T09:00:00Z"), to: new Date(now.getTime() - 3 * 3600000) });

  // ---- 3. An upcoming night and a past one, so the brand page has a history ----
  const rooftop = await makeEvent(orgId, {
    code: "ROOF04", slug: "rooftop-sessions-vol-4", title: "Rooftop Sessions: Vol. 4",
    description: "Live music at dusk, above the city. Four acts, one long evening.",
    kind: "physical", startAt: new Date("2026-12-12T17:00:00.000Z"), endAt: new Date("2026-12-12T22:00:00.000Z"), capacity: 180,
    bannerUrl: `${WEB}/demo-video/rooftop.jpg`, status: "published", category: "music",
    tiers: [{ name: "General entry", description: "Standing, first drink on us.", price: 8000, qty: 180, sold: 34 }],
  });
  await register(rooftop, pool.slice(170, 204), { from: new Date("2026-09-12T09:00:00Z"), to: new Date() });

  const past = [
    { code: "MIXER04", slug: "creators-mixer-april", title: "Creators Mixer: April Edition", day: "2026-04-25", banner: "workshop", cat: "community", tier: { name: "RSVP", description: "Free.", price: 0, qty: 60, sold: 24 }, from: "2026-04-02" },
    { code: "ROOF03", slug: "rooftop-sessions-vol-3", title: "Rooftop Sessions: Vol. 3", day: "2026-06-06", banner: "rooftop", cat: "music", tier: { name: "General entry", description: "Standing.", price: 7000, qty: 150, sold: 58 }, from: "2026-05-04" },
    { code: "FOLIO26", slug: "portfolio-night", title: "Portfolio Night", day: "2026-07-18", banner: "workshop", cat: "arts-culture", tier: { name: "Seat", description: "Show your work, get honest notes.", price: 5000, qty: 90, sold: 64 }, from: "2026-06-10" },
    { code: "MIXER08", slug: "creators-mixer-august", title: "Creators Mixer: August Edition", day: "2026-08-15", banner: "rooftop", cat: "community", tier: { name: "RSVP", description: "Free.", price: 0, qty: 100, sold: 72 }, from: "2026-07-20" },
  ];
  let offset = 0;
  for (const e of past) {
    const made = await makeEvent(orgId, {
      code: e.code, slug: e.slug, title: e.title, description: "An evening from the Lumen Collective archive.",
      kind: "physical", startAt: new Date(e.day + "T17:00:00.000Z"), endAt: new Date(e.day + "T21:00:00.000Z"), capacity: e.tier.qty,
      bannerUrl: `${WEB}/demo-video/${e.banner}.jpg`, status: "ended", category: e.cat, tiers: [e.tier],
    });
    // Guests come back: past events draw from the same pool of people.
    const guests = pool.slice(offset, offset + e.tier.sold);
    offset += 17;
    await register(made, guests, { checkedIn: 0.86, scannedBy: owner.id, scannedAt: new Date(e.day + "T17:05:00.000Z"), from: new Date(e.from + "T09:00:00Z"), to: new Date(e.day + "T12:00:00Z") });
  }

  // ---- 4. One campaign already sent, so the Campaigns page is not empty ----
  const audience = await prisma.campaignAudience.create({
    data: { organizationId: orgId, eventId: summit.ev.id, name: "Everyone registered: Lagos Creators Summit 2026", kind: "smart", smartKey: "all-registrations", cachedCount: 142, cachedAt: now, createdById: owner.id },
  });
  const body = "Hello,\n\nYour seat at Lagos Creators Summit 2026 is confirmed. Doors open at 9am on Saturday 14 November at The Foundry, Victoria Island.\n\nBring your ticket QR code. We will take care of the rest.\n\nSee you there,\nLumen Collective";
  await prisma.campaign.create({
    data: {
      organizationId: orgId, eventId: summit.ev.id, name: "Seat confirmed: what to expect",
      subject: "Your seat is confirmed. Here is what to expect", previewText: "Doors open at 9am. Bring your QR code.",
      bodyMarkdown: body, bodyHtml: body.split("\n\n").map((p) => `<p>${p.replace(/\n/g, "<br>")}</p>`).join(""),
      fromName: "Lumen Collective", fromEmail: "no-reply@orkora.events",
      status: "sent", sendMode: "now", audienceId: audience.id, createdById: owner.id,
      createdAt: new Date(now.getTime() - 3 * 86400000), sentStartedAt: new Date(now.getTime() - 3 * 86400000), sentCompletedAt: new Date(now.getTime() - 3 * 86400000 + 120000),
      recipientCount: 131,
    },
  });

  const counts = {
    events: await prisma.event.count(), tiers: await prisma.ticketTier.count(),
    registrations: await prisma.registration.count(), tickets: await prisma.ticket.count(),
    orders: await prisma.order.count(), users: await prisma.user.count(),
  };
  const sample = await prisma.ticket.findFirst({ where: { registration: { eventId: workshop.ev.id }, checkedInAt: null }, select: { code: true, holderName: true } });
  console.log(JSON.stringify({ orgId, summitId: summit.ev.id, workshopId: workshop.ev.id, counts, checkinSample: sample }, null, 1));
}

main().catch((e) => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
