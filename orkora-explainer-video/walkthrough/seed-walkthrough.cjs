// Adds the walk-through scenes' demo content to the ISOLATED video database
// (orkora_video). Run AFTER ../pipeline/seed-demo.cjs. Safe to re-run: it
// removes what it added last time first. Everything here is fictional.
//
//   DATABASE_URL=postgresql://orkora:orkora@localhost:5432/orkora_video node seed-walkthrough.cjs
//
// What it adds to "Lagos Creators Summit 2026" (code LCS2026):
//   - Chidinma Obi's Standard ticket (the guest the story follows)
//   - live room: chat, questions (some anonymous, with upvotes), an open
//     event-wide poll with votes, and a spotlight link to the speaker's slides
//   - three published recordings, session feedback from guests
//   - Brand Home followers, and a sent "thank you" campaign with a PDF and
//     open counts
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { createRequire } = require("node:module");
const REPO = path.resolve(__dirname, "..", "..");
const apiRequire = createRequire(path.join(REPO, "apps/api/package.json"));
const { PrismaClient } = apiRequire("@prisma/client");

if (!/orkora_video/.test(process.env.DATABASE_URL || "")) {
  console.error("Refusing to run: DATABASE_URL must point at the orkora_video database.");
  process.exit(2);
}

const prisma = new PrismaClient();
const WEB = "http://localhost:3100";
const CHIDINMA = { email: "chidinma.obi@mail.example", fullName: "Chidinma Obi" };
const CHIDINMA_CODE = "LCSCHDNM26";
const TAG = "[walkthrough]"; // marks rows this script owns

let seed = 20261115;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);

// The local API's pepper, read at run time from the repo's own local .env so
// the document open counts match what the API computes. Never printed.
function localPepper() {
  if (process.env.REFRESH_TOKEN_PEPPER) return process.env.REFRESH_TOKEN_PEPPER;
  const env = fs.readFileSync(path.join(REPO, "apps/api/.env"), "utf8");
  const m = env.match(/^REFRESH_TOKEN_PEPPER=(.*)$/m);
  if (!m) throw new Error("REFRESH_TOKEN_PEPPER not found in apps/api/.env");
  return m[1].trim().replace(/^['"]|['"]$/g, "");
}
const recipientKey = (pepper, campaignId, email) =>
  crypto.createHmac("sha256", pepper).update(`doc|${campaignId}|${email.trim().toLowerCase()}`).digest("base64url").slice(0, 22);

async function main() {
  const summit = await prisma.event.findUnique({ where: { code: "LCS2026" }, include: { tiers: true, sessions: true } });
  if (!summit) throw new Error("Run ../pipeline/seed-demo.cjs first: LCS2026 is missing.");
  const orgId = summit.organizationId;
  const owner = await prisma.user.findFirst({ where: { email: "adaeze@lumencollective.example" } });

  // ---- clean up the previous run ----
  await prisma.liveSpotlight.deleteMany({ where: { eventId: summit.id } });
  await prisma.poll.deleteMany({ where: { eventId: summit.id } });
  await prisma.channel.deleteMany({ where: { eventId: summit.id } });
  await prisma.recording.deleteMany({ where: { eventId: summit.id } });
  await prisma.eventFeedback.deleteMany({ where: { eventId: summit.id } });
  await prisma.brandSubscriber.deleteMany({ where: { organizationId: orgId } });
  const oldCamps = await prisma.campaign.findMany({ where: { organizationId: orgId, name: { startsWith: TAG } }, select: { id: true } });
  for (const c of oldCamps) await prisma.campaign.delete({ where: { id: c.id } });
  const oldChi = await prisma.user.findUnique({ where: { email: CHIDINMA.email } });
  if (oldChi) {
    const regs = await prisma.registration.findMany({ where: { userId: oldChi.id }, select: { id: true } });
    const regIds = regs.map((r) => r.id);
    await prisma.$executeRawUnsafe("delete from checkins where ticket_id in (select id from tickets where registration_id = any($1::uuid[]))", regIds);
    await prisma.ticket.deleteMany({ where: { registrationId: { in: regIds } } });
    await prisma.order.deleteMany({ where: { userId: oldChi.id } });
    await prisma.registration.deleteMany({ where: { userId: oldChi.id } });
    await prisma.pollVote.deleteMany({ where: { userId: oldChi.id } });
    await prisma.messageUpvote.deleteMany({ where: { userId: oldChi.id } });
    await prisma.user.delete({ where: { id: oldChi.id } });
  }

  // ---- Chidinma and her ticket ----
  const chi = await prisma.user.create({ data: { ...CHIDINMA, emailVerified: true } });
  const standard = summit.tiers.find((t) => t.name === "Standard");
  const reg = await prisma.registration.create({
    data: { eventId: summit.id, userId: chi.id, status: "confirmed", formResponses: { company: "Paperboat Design", role: "Designer", dietary: "Vegetarian" } },
  });
  await prisma.ticket.create({
    data: { registrationId: reg.id, tierId: standard.id, code: CHIDINMA_CODE, holderName: CHIDINMA.fullName, holderEmail: CHIDINMA.email, status: "issued" },
  });

  // Guests registered for the summit (seed-demo made 142).
  const guests = (await prisma.registration.findMany({ where: { eventId: summit.id, userId: { not: chi.id } }, include: { user: true }, orderBy: { createdAt: "asc" } })).map((r) => r.user);
  const g = (i) => guests[i % guests.length];
  const minutesAgo = (m) => new Date(Date.now() - m * 60000);

  // ---- live room: chat ----
  const chat = await prisma.channel.create({ data: { eventId: summit.id, kind: "chat", title: "Event chat" } });
  const chatLines = [
    [0, "Good morning from row 6!", 41],
    [3, "The coffee here is serious. Thank you, Lumen", 37],
    [7, "Anyone else from Yaba? Let us link up at lunch", 30],
    [12, "That opening line about pricing your work hit home", 22],
    [18, "Is the pricing workshop in the Studio room?", 15],
    [24, "Yes, Studio, straight after this session", 14],
    [29, "Loving the energy in here today", 6],
    [33, "Folake just said 'charge for the thinking, not the hours'. Writing that down", 3],
  ];
  for (const [i, body, ago] of chatLines) {
    await prisma.message.create({ data: { channelId: chat.id, userId: g(i).id, body, createdAt: minutesAgo(ago) } });
  }

  // ---- live room: questions, upvotes ----
  const qa = await prisma.channel.create({ data: { eventId: summit.id, kind: "qa", title: "Questions" } });
  const questions = [
    { user: chi, body: "How do you tell a client your price has gone up without losing them?", anonymous: true, votes: 64, ago: 9 },
    { user: g(40), body: "What is the first thing you would automate in a small studio?", anonymous: false, votes: 31, ago: 14 },
    { user: g(52), body: "Is it ever worth working for exposure?", anonymous: true, votes: 27, ago: 11 },
    { user: g(61), body: "How do you price a brand identity for a first-time founder?", anonymous: false, votes: 18, ago: 7 },
    { user: g(75), body: "Will the slides be shared after the session?", anonymous: false, votes: 9, ago: 4 },
  ];
  let voter = 0;
  for (const q of questions) {
    const m = await prisma.message.create({ data: { channelId: qa.id, userId: q.user.id, body: q.body, isAnonymous: q.anonymous, createdAt: minutesAgo(q.ago) } });
    const ups = [];
    for (let k = 0; k < q.votes; k++) ups.push({ messageId: m.id, userId: g(voter + k).id });
    voter += 7;
    await prisma.messageUpvote.createMany({ data: ups, skipDuplicates: true });
  }

  // ---- live room: an open, event-wide poll with votes ----
  const options = [
    { id: "1", label: "A new product or app" },
    { id: "2", label: "My own studio or agency" },
    { id: "3", label: "A film, book or album" },
    { id: "4", label: "A community or event" },
  ];
  const poll = await prisma.poll.create({
    data: { eventId: summit.id, question: "What are you building next?", options, status: "open", multiSelect: false },
  });
  const weights = [0.31, 0.38, 0.19, 0.12];
  const votes = guests.slice(0, 128).map((u) => {
    const r = rnd();
    let acc = 0, pick = "1";
    for (let k = 0; k < weights.length; k++) { acc += weights[k]; if (r <= acc) { pick = options[k].id; break; } }
    return { pollId: poll.id, userId: u.id, optionIds: [pick] };
  });
  await prisma.pollVote.createMany({ data: votes, skipDuplicates: true });

  // ---- live room: spotlight pushed to every phone ----
  await prisma.liveSpotlight.create({
    data: {
      eventId: summit.id, kind: "link", title: "Folake's slides: Pricing your creative work",
      body: "Tap to open the deck from this session.", url: "https://orkora.events/demo/slides", active: true, updatedByUserId: owner?.id ?? null,
    },
  });

  // ---- recordings on demand ----
  const sess = (t) => summit.sessions.find((s) => s.title.startsWith(t));
  const recs = [
    { title: "Opening: making a living from making things", session: sess("Opening"), dur: 2580 },
    { title: "Panel: from Lagos to everywhere", session: sess("Panel"), dur: 3420 },
    { title: "Workshop: pricing your creative work", session: sess("Workshop: pricing"), dur: 4860 },
  ];
  for (const [i, r] of recs.entries()) {
    await prisma.recording.create({
      data: {
        eventId: summit.id, sessionId: r.session?.id ?? null, title: r.title, description: "Recorded live at Lagos Creators Summit 2026.",
        source: "link", url: "https://vimeo.com/76979871", durationSec: r.dur, visibility: "ticket", publishedAt: new Date(Date.now() - (3 - i) * 3600000),
      },
    });
  }

  // ---- feedback, overall and by session ----
  const rated = summit.sessions.filter((s) => !/coffee|lunch/i.test(s.title));
  const comments = ["Best day of the year for my work.", "The pricing workshop alone was worth it.", "More time for questions next time, please.", "Met two people I will work with.", "Lunch was a proper long lunch. Loved it.", null, null, null];
  for (let i = 0; i < 96; i++) {
    const s = i % 3 === 0 ? null : rated[i % rated.length];
    const u = g(i + 3);
    await prisma.eventFeedback.create({
      data: {
        organizationId: orgId, eventId: summit.id, sessionId: s?.id ?? null, userId: u.id, attendeeEmail: u.email,
        rating: rnd() < 0.72 ? 5 : 4, npsScore: rnd() < 0.68 ? (rnd() < 0.5 ? 10 : 9) : (rnd() < 0.7 ? 8 : 7),
        comment: comments[i % comments.length], createdAt: new Date(Date.now() - rnd() * 6 * 3600000),
      },
    });
  }

  // ---- Brand Home followers ----
  await prisma.brandSubscriber.createMany({
    data: guests.slice(0, 86).map((u, i) => ({ organizationId: orgId, email: u.email, createdAt: new Date(Date.now() - (i + 1) * 3 * 3600000) })),
    skipDuplicates: true,
  });

  // ---- a sent thank-you campaign with the slides attached, and open counts ----
  const audience = await prisma.campaignAudience.findFirst({ where: { organizationId: orgId, eventId: summit.id } });
  if (!audience || !owner) throw new Error("Run ../pipeline/seed-demo.cjs first: the summit audience or the owner is missing.");
  const body = "Hello,\n\nThank you for spending Saturday with us at Lagos Creators Summit.\n\nThe slides from every talk are attached, and the recordings are waiting for you on demand.\n\nSee you at the next one,\nLumen Collective";
  const camp = await prisma.campaign.create({
    data: {
      organizationId: orgId, eventId: summit.id, name: `${TAG} Thank you for coming`,
      subject: "Thank you for coming. Your slides are here", previewText: "Every deck from the summit, in one PDF.",
      bodyMarkdown: body, bodyHtml: body.split("\n\n").map((p) => `<p>${p.replace(/\n/g, "<br>")}</p>`).join(""),
      fromName: "Lumen Collective", fromEmail: "no-reply@orkora.events",
      status: "sent", sendMode: "now", audienceId: audience.id, createdById: owner.id,
      documentUrl: `${WEB}/demo-video/summit-slides.pdf`, documentName: "Lagos Creators Summit 2026 slides.pdf", documentSizeBytes: 4718592,
      createdAt: new Date(Date.now() - 26 * 3600000), sentStartedAt: new Date(Date.now() - 26 * 3600000), sentCompletedAt: new Date(Date.now() - 26 * 3600000 + 90000),
      recipientCount: guests.length,
    },
  });
  await prisma.campaignSend.createMany({
    data: guests.map((u) => ({ campaignId: camp.id, organizationId: orgId, userId: u.id, recipientEmail: u.email, recipientName: u.fullName, status: "delivered", sentAt: new Date(Date.now() - 26 * 3600000) })),
    skipDuplicates: true,
  });
  const pepper = localPepper();
  const openers = guests.slice(0, 97);
  for (const [i, u] of openers.entries()) {
    await prisma.$executeRawUnsafe(
      "insert into campaign_document_downloads (campaign_id, recipient_key, download_count) values ($1::uuid, $2, $3) on conflict do nothing",
      camp.id, recipientKey(pepper, camp.id, u.email), i % 4 === 0 ? 2 : 1,
    );
  }

  console.log(JSON.stringify({ chidinmaTicket: CHIDINMA_CODE, pollVotes: votes.length, questions: questions.length, recordings: recs.length, feedback: 96, followers: 86, thankYouCampaignId: camp.id }, null, 1));
}

main().catch((e) => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
