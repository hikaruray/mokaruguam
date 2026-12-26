// Checks the gates that stop a booking being taken without the money.
//
//   npm run check:gates
//
// SAFETY — READ THIS BEFORE CHANGING ANYTHING HERE
// On 2026-09-11 a "control experiment" was posted to the LIVE booking API to
// see whether it would be rejected. It was not: a real booking was created and
// the owner got a notification email for a guest who does not exist. This file
// exists so that question never has to be asked of production again.
//
// It calls the route handlers in-process, with the environment blanked first:
//   SUPABASE_*  unset -> lib/store falls back to a local JSON file
//   RESEND_API_KEY unset -> lib/email logs instead of sending
// Both are set before any project module is imported, because lib/paypal reads
// its credentials at module load. Nothing here reaches the network, the real
// database, or anyone's inbox.
//
// The gates, in the order a request meets them:
//   0  no request type            -> 400, nothing saved
//   1  restaurant with no hold    -> 402, nothing saved
//   2  confirming such a booking  -> 409, and 409 again if already captured
//      ...but a TOUR with no hold must still confirm. Gate 2 written one word
//      wider stops every confirmation from 2026-10-01 onwards.
//
//   3  a capture that fails        -> 502 and still pending (409 + expired
//      when the hold died). Asserted since 2026-09-17 by answering PayPal
//      with a stub fetch — see "Money that DOES move". Until then this line
//      said gate 3 was not covered, which was true and worth saying.

// --- Blank the environment BEFORE importing anything from the project ------
for (const key of [
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "RESEND_API_KEY",
  "PAYPAL_CLIENT_ID",
  "PAYPAL_CLIENT_SECRET",
]) {
  delete process.env[key];
}

// PayPal is then switched back on with credentials that are obviously not
// credentials. Deleting them entirely made isPaypalConfigured() false, which
// sent every restaurant case down the "we cannot take this right now" branch —
// so the 402 and 409 the design actually specifies were never executed once,
// while the suite reported all green. In production PayPal IS configured, so
// those are the paths that matter.
//
// Safe because nothing asserted below reaches PayPal: gates 1 and 2 return
// before any PayPal call, and the one block that does call it replaces fetch
// with a stub that refuses every URL outside the sandbox host. These strings
// could not authenticate against anything if a request ever did get out.
process.env.PAYPAL_CLIENT_ID = "not-a-real-client-id";
process.env.PAYPAL_CLIENT_SECRET = "not-a-real-secret";
process.env.PAYPAL_ENV = "sandbox";
// Keep writes inside the scratch directory rather than the repo's own data dir.
process.env.NEXT_PUBLIC_SITE_URL = "http://localhost:3000";
// Pinned so the token assertions below can compare against literal strings.
// Without this the signing key would fall through to ADMIN_PASSWORD, which this
// file sets later, and the "already-sent links still work" check would be
// comparing a value to itself.
process.env.CANCEL_TOKEN_SECRET = "gate-check-secret";

// --- No network, enforced rather than assumed -----------------------------
//
// 🔴 Found 2026-09-17. The header above said nothing here reaches the network,
// and since 2026-09-12 that was false: the honeypot test posts a request
// carrying a PayPal order id, the booking route calls getOrder(), and
// lib/paypal.ts made a REAL token request to api-m.sandbox.paypal.com with the
// fake credentials. PayPal answered 401 and the assertion still passed, so the
// suite stayed green while quietly depending on the internet — and it would
// have kept doing so for any future call nobody thought to stub.
//
// So fetch is replaced for the whole run, before any project module loads.
// By default every request throws. The one block that exercises PayPal sets
// stubReply for its duration, and even then only the sandbox host answers.
type StubCall = { url: string; body: string };
const calls: StubCall[] = [];
let stubReply: ((url: string) => Response) | null = null;
// Set only by the block that reads the mails: Resend then "accepts" them here.
let mailbox: ((mail: unknown) => void) | null = null;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (mailbox && url === "https://api.resend.com/emails") {
    mailbox(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ id: "mail-stub" }), { status: 200 });
  }
  if (!stubReply) {
    throw new Error(`check:gates allows no network access: ${url}`);
  }
  if (!url.startsWith("https://api-m.sandbox.paypal.com/")) {
    throw new Error(`check:gates stub refused a request outside the PayPal sandbox: ${url}`);
  }
  calls.push({ url, body: String(init?.body ?? "") });
  if (url.endsWith("/v1/oauth2/token")) {
    return new Response(JSON.stringify({ access_token: "stub-token", expires_in: 3600 }), {
      status: 200,
    });
  }
  return stubReply(url);
}) as typeof fetch;

import { mkdtempSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.chdir(mkdtempSync(join(tmpdir(), "gates-")));

let failed = 0;
function check(ok: boolean, label: string, detail: string) {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label} -> ${detail}`);
}

// Each request comes from its own address.
//
// The per-IP throttle allows five submissions a minute, and every call here
// shares one instance — so once this file grew past five posts the later gates
// started answering 429 and the assertions failed for a reason that had nothing
// to do with what they were testing. Giving each call a distinct address takes
// the throttle out of the way. It is therefore NOT exercised by this suite.
let callNo = 0;
const post = (url: string, body: unknown) =>
  new Request(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-forwarded-for": `203.0.113.${++callNo}`,
    },
    body: JSON.stringify(body),
  });

// Guam calendar days from today, as refundDecision and the past-date gate
// count them.
const guamInDays = (n: number) => {
  const g = new Date(Date.now() + 10 * 3600_000);
  return new Date(Date.UTC(g.getUTCFullYear(), g.getUTCMonth(), g.getUTCDate() + n))
    .toISOString()
    .slice(0, 10);
};

// 🔴 Relative, not a literal. This was "2026-10-20" until that date was about
// to pass: from 10-21 every request below would have been refused as a past
// date, and the tour that must go through would have failed for a reason that
// has nothing to do with the gate it tests.
const requestDate = `${guamInDays(5)} 18:00`;

const baseRequest = {
  name: "検証 太郎",
  email: "gate-check@example.invalid",
  phone: "090-0000-0000",
  preferredDate: requestDate,
  hotel: "未定",
  guests: 2,
  adults: 2,
};

const { POST: bookingPost } = await import("@/app/api/booking/route");
const { listBookings } = await import("@/lib/store");

console.log("\n--- Gate 0: a request must say which kind it is ---");

for (const [label, requestType] of [
  ["no request type at all", undefined],
  ["empty request type", ""],
  ["unknown request type", "hotel"],
] as [string, unknown][]) {
  const res = await bookingPost(
    post("http://localhost/api/booking", { ...baseRequest, requestType }),
  );
  check(res.status === 400, label, `HTTP ${res.status} (expected 400)`);
}

console.log("\n--- Gate 1: a restaurant request needs the money held ---");

// Complete in every other way — a named restaurant and an answer for a full
// one — so the only thing missing is the money. Gate 0b sits in front of this
// one and would otherwise answer first, and a 400 here would look like gate 1
// working when it had never run.
const noHold = await bookingPost(
  post("http://localhost/api/booking", {
    ...baseRequest,
    requestType: "restaurant",
    partnerName: "Proa",
    fallbackChoice: "cancel",
  }),
);
// 402, not 503: PayPal is configured here as it is in production, so the
// refusal is about this request having no hold — the condition the design
// specifies. Nothing was saved either; that is asserted by row count below.
check(
  noHold.status === 402,
  "restaurant, no hold",
  `HTTP ${noHold.status} (expected 402)`,
);
const noHoldBody = (await noHold.json()) as { error?: string; ok?: boolean };
check(
  noHoldBody.ok !== true,
  "restaurant refusal does not report success",
  JSON.stringify(noHoldBody).slice(0, 90),
);

console.log("\n--- Gate 0b: a restaurant request must be arrangeable ---");

// Both answers are impossible to get later without stopping the arrangement and
// emailing the guest — and that pause is what outlives a PayPal hold. Neither
// has a safe default: "cancel" gives up a booking they may have wanted,
// "suggest" spends their money somewhere they did not choose.
const noShop = await bookingPost(
  post("http://localhost/api/booking", {
    ...baseRequest,
    requestType: "restaurant",
    fallbackChoice: "cancel",
  }),
);
check(
  noShop.status === 400,
  "restaurant with no restaurant named",
  `HTTP ${noShop.status} (expected 400)`,
);

for (const [label, fallbackChoice] of [
  ["no answer at all", undefined],
  ["an unknown answer", "maybe"],
] as [string, unknown][]) {
  const res = await bookingPost(
    post("http://localhost/api/booking", {
      ...baseRequest,
      requestType: "restaurant",
      partnerName: "Proa",
      fallbackChoice,
    }),
  );
  check(
    res.status === 400,
    `restaurant, full-restaurant question: ${label}`,
    `HTTP ${res.status} (expected 400)`,
  );
}

console.log("\n--- What the server refuses that the browser also refuses ---");

// Every rule the form enforces has to hold at the API too: the form's own
// attributes are a convenience, and nothing stops a request arriving without
// them. The tour path needs no payment, so it is reachable by anyone.
const oversized = await bookingPost(
  post("http://localhost/api/booking", {
    ...baseRequest,
    requestType: "tour",
    partnerName: "あ".repeat(500),
  }),
);
check(
  oversized.status === 400,
  "an oversized partner name is refused (it lands in the owner's inbox)",
  `HTTP ${oversized.status} (expected 400)`,
);

// Adding the three groups up and checking only the sum accepts this: it totals
// 5, and reaches the owner as「大人-5名・子供(4-11歳)10名」.
const negativeAdults = await bookingPost(
  post("http://localhost/api/booking", {
    ...baseRequest,
    requestType: "tour",
    adults: -5,
    children4to11: 10,
    children0to3: 0,
  }),
);
check(
  negativeAdults.status === 400,
  "a negative headcount is refused even when the total looks sane",
  `HTTP ${negativeAdults.status} (expected 400)`,
);

// A mistyped year. Nothing is charged in the end, but on the restaurant path it
// would hold the guest's money for a meal that already happened.
const pastDate = await bookingPost(
  post("http://localhost/api/booking", {
    ...baseRequest,
    requestType: "tour",
    preferredDate: "2020-01-01 09:00",
  }),
);
check(
  pastDate.status === 400,
  "a date in the past is refused",
  `HTTP ${pastDate.status} (expected 400)`,
);

console.log("\n--- The honeypot drops bots, not guests who paid ---");

const { isBot } = await import("@/lib/spam");
// 🔴 The rename is the fix, so assert the rename. An input named `company`
// under a label reading「会社名」is what an address autofill fills in, and a
// trip here discards the request in silence.
check(
  isBot({ mg_field_2: "filled" }) === true &&
    isBot({ company: "ACME Corp" } as Record<string, unknown>) === false,
  "an autofilled company name no longer trips it",
  "only mg_field_2 counts",
);

const trapped = await bookingPost(
  post("http://localhost/api/booking", {
    ...baseRequest,
    requestType: "tour",
    mg_field_2: "i am a bot",
  }),
);
check(
  trapped.status === 200,
  "a tripped honeypot still answers 200 so the bot does not retry",
  `HTTP ${trapped.status} (expected 200)`,
);

// 🔴 And the exception. An approved PayPal order id cannot be produced by a
// bot — our server mints it and only a human completing PayPal's flow approves
// it. Dropping a request that carries one abandons a guest who has already
// agreed to pay. It must reach the real gates instead; gate 1 answering 402
// here is proof it got past the honeypot.
const paidButTrapped = await bookingPost(
  post("http://localhost/api/booking", {
    ...baseRequest,
    requestType: "restaurant",
    partnerName: "Proa",
    fallbackChoice: "cancel",
    mg_field_2: "autofilled",
    paypalOrderId: "ORDER-APPROVED",
  }),
);
check(
  paidButTrapped.status !== 200,
  "but a request carrying an approved order is never silently dropped",
  `HTTP ${paidButTrapped.status} (200 would mean it vanished)`,
);

console.log("\n--- Nothing refused was written ---");

// The point of the gates is not the status code, it is that no booking exists
// to go and work on afterwards. Count the rows, after every refusal above.
const rows = await listBookings();
check(
  rows.length === 0,
  "no bookings saved by any refused request",
  `${rows.length} rows (expected 0)`,
);

console.log("\n--- A tour request still goes through ---");

// The mirror image, and the one that would break the business on 2026-10-01 if
// a gate were written too broadly: arranging a partner tour involves no payment
// at all, so it must be accepted with no hold.
const tour = await bookingPost(
  post("http://localhost/api/booking", {
    ...baseRequest,
    requestType: "tour",
    partnerName: "Joe's Jet Ski",
    // A family, so the age split has something to carry.
    children4to11: 1,
    children0to3: 1,
  }),
);
check(tour.status === 200, "tour, no payment", `HTTP ${tour.status} (expected 200)`);

const after = await listBookings();
check(after.length === 1, "the tour request was saved", `${after.length} rows (expected 1)`);
check(
  after[0]?.requestType === "tour",
  "saved with its request type",
  `${after[0]?.requestType} (expected "tour")`,
);
check(
  after[0]?.payment === "none",
  "and with no payment attached",
  `${after[0]?.payment} (expected "none")`,
);
check(
  after[0]?.partnerName === "Joe's Jet Ski",
  "and with the partner we are to arrange with",
  `"${after[0]?.partnerName}"`,
);
// Owner request 2026-09-17. The split used to reach only the owner's email,
// and a jet ski or a trial dive has an age limit the partner has to check.
check(
  after[0]?.guests === 4 &&
    after[0]?.adults === 2 &&
    after[0]?.children4to11 === 1 &&
    after[0]?.children0to3 === 1,
  "and with the adults / children split, not only the total",
  `${after[0]?.guests} = ${after[0]?.adults} + ${after[0]?.children4to11} + ${after[0]?.children0to3}`,
);
{
  const { partnerDispatchEmail: dispatchOf } = await import("@/lib/booking-emails");
  const withSplit = dispatchOf(after[0]!).text;
  check(
    withSplit.includes("子供(0-3歳)1名") && withSplit.includes("1 child(ren) aged 0-3"),
    "the partner's request mail states the ages, in both languages",
    withSplit.split("\n").find((l) => l.startsWith("内訳")) ?? "(no breakdown line)",
  );
  // A booking from before the split was stored must not be described as all
  // adults. Saying nothing is the honest answer.
  const oldRow = dispatchOf({ ...after[0]!, adults: null, children4to11: null, children0to3: null }).text;
  check(
    !oldRow.includes("内訳") && !oldRow.includes("adult"),
    "and says nothing about ages when the split was never recorded",
    oldRow.includes("内訳") ? "breakdown line present" : "no breakdown line",
  );
}

// 🔴 The asymmetry in gate 0b, asserted from the free side. A tour moves no
// money, so an incomplete request costs one email to ask what they meant —
// refusing it would turn away a free enquiry on the strength of a form field.
// The gates are strict exactly where money is.
const tourNoPartner = await bookingPost(
  post("http://localhost/api/booking", { ...baseRequest, requestType: "tour" }),
);
check(
  tourNoPartner.status === 200,
  "a tour with nothing named is still accepted",
  `HTTP ${tourNoPartner.status} (expected 200)`,
);

// A restaurant request that answers both questions and holds no money is
// refused by gate 1, not saved — already asserted above. The complete
// restaurant path (with a hold) cannot run here: it needs PayPal.
const saved = await listBookings();
check(
  saved.every((b) => b.requestType === "tour"),
  "and nothing but tours reached the store",
  `${saved.length} rows, all tours`,
);

// The tour above is dated after 2026-09-30 on purpose. The charter cutoff
// rejected anything after that without looking at the request type, and every
// date the new business handles is after it — so its removal is load-bearing,
// not tidying. If this file ever starts failing at the assertion above with a
// message about ガイドツアー, the cutoff has come back. The date is relative
// now, so assert it is still on the far side of the old cutoff.
check(
  requestDate > "2026-09-30",
  "the request date is after the old charter cutoff",
  requestDate,
);

console.log("\n--- The form sends what the server demands ---");

// check:gates calls the routes directly and supplies requestType by hand, so it
// cannot notice whether the browser does. Until stage 4 landed it did not, and
// every real submission was refused by gate 0 while this suite reported green —
// which is why the fact is asserted from the source rather than assumed.
const formSource = await readFile(
  join(import.meta.dirname, "..", "src", "components", "BookingForm.tsx"),
  "utf8",
);
check(
  /requestType:\s*requestType as RequestType/.test(formSource),
  "BookingForm sends requestType (stage 4 landed)",
  "readForm() fills it from the chosen option",
);
// 🔴 The one way stage 4 could be "finished" and still be a money bug: a
// default. "tour" makes a paid restaurant arrangement free; "restaurant"
// charges $10 for something given away. The state must start null.
check(
  /useState<RequestType \| null>\(null\)/.test(formSource),
  "and starts with no kind pre-selected",
  "requestType begins as null — neither path is a default",
);
// PayPal on the tour path contradicts「お客様のお支払いはありません」the moment
// it renders, even briefly (design §6-5).
// Since 2026-10-19 payment is offered on two paths (restaurant, arrange), so
// the check is that it goes through isPaidRequest and that a tour is not one.
const { isPaidRequest: paidKind } = await import("@/lib/request-types");
check(
  /const takesPayment = requestType !== null && isPaidRequest\(requestType\) && PAYPAL_ENABLED/.test(formSource) &&
    paidKind("restaurant") && paidKind("arrange") && !paidKind("tour"),
  "and only offers payment on the paid paths (never a partner tour)",
  "takesPayment requires isPaidRequest",
);

console.log("\n--- Gate 2: confirming needs a live hold, for restaurants only ---");

const { POST: adminPost } = await import("@/app/api/admin/booking/route");
const { addBooking, setBookingPayment, getBooking, setBookingStatus, setBookingAuthorization } = await import("@/lib/store");

process.env.ADMIN_PASSWORD = "gate-check";

const admin = (id: string, action: string) =>
  adminPost(
    new Request("http://localhost/api/admin/booking", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        cookie: "admin=gate-check",
      },
      body: JSON.stringify({ id, action }),
    }),
  );

const seed = async (over: Record<string, unknown>) =>
  addBooking({
    name: "検証",
    email: "gate-check@example.invalid",
    phone: "090-0000-0000",
    requestType: null,
    partnerName: "",
    fallbackChoice: null,
    budgetHint: "",
    cuisineHint: "",
    planId: "middle",
    planName: "5時間プラン",
    preferredDate: requestDate,
    hotel: "未定",
    guests: 2,
    spots: "",
    notes: "",
    ...over,
  } as Parameters<typeof addBooking>[0]);

// A restaurant with no hold must not be confirmable — this is the case that
// used to email the guest 「お支払い: $0.00（決済確定済み）」.
const restNoHold = await seed({ requestType: "restaurant", partnerName: "Proa" });
const r1 = await admin(restNoHold.id, "confirm");
check(r1.status === 409, "restaurant, no hold, confirm", `HTTP ${r1.status} (expected 409)`);

// 🔴 The mirror image, and the reason gate 2 is restricted to restaurants:
// arranging a partner tour never touches PayPal, so payment is "none" by
// design. A gate written one word wider stops every confirmation from
// 2026-10-01 onwards. This assertion is the regression test for that.
const tourRow = await seed({ requestType: "tour", partnerName: "Joe's Jet Ski" });
const r2 = await admin(tourRow.id, "confirm");
check(r2.status === 200, "tour, no hold, confirm (gate 2 must NOT catch it)", `HTTP ${r2.status} (expected 200)`);

// Pre-pivot charter rows are request-only too and must stay operable.
const legacyRow = await seed({ requestType: null });
const r3 = await admin(legacyRow.id, "confirm");
check(r3.status === 200, "pre-pivot row, confirm", `HTTP ${r3.status} (expected 200)`);

const legacyDecline = await seed({ requestType: null });
const r4 = await admin(legacyDecline.id, "decline");
check(r4.status === 200, "pre-pivot row, decline", `HTTP ${r4.status} (expected 200)`);

// A charged row whose status never moved: the money is taken. Confirming must
// refuse, and must NOT tell the owner to send the guest for another payment.
const stuck = await seed({ requestType: "restaurant", partnerName: "Proa" });
await setBookingPayment(stuck.id, { payment: "captured", paypalCaptureId: "CAP-TEST" });
const r5 = await admin(stuck.id, "confirm");
const r5body = (await r5.json()) as { error?: string };
check(r5.status === 409, "restaurant, already captured, confirm", `HTTP ${r5.status} (expected 409)`);
check(
  !(r5body.error ?? "").includes("再度のお手続き"),
  "and does not send an already-charged guest to pay again",
  `"${(r5body.error ?? "").slice(0, 40)}…"`,
);

// 🔴 A settled booking is not actionable. The buttons only appear on pending
// rows, so the way in is a stale screen — the guest cancels in one tab while
// the owner has the list open in another. Confirming then sent someone who had
// called off their booking「お手配が完了しました」, in an email nobody can recall.
const settledTour = await seed({ requestType: "tour", partnerName: "Joe's Jet Ski" });
await setBookingStatus(settledTour.id, "cancelled");
const reconfirm = await admin(settledTour.id, "confirm");
check(
  reconfirm.status === 409,
  "a cancelled booking cannot be confirmed back to life",
  `HTTP ${reconfirm.status} (expected 409)`,
);
check(
  (await getBooking(settledTour.id))?.status === "cancelled",
  "and it stays cancelled",
  String((await getBooking(settledTour.id))?.status),
);

console.log("\n--- What the restaurant path has to remember ---");

// The write side of gate 0b. The API refuses a request missing either answer —
// asserted above — but a field that is read and then dropped on the way to the
// store fails silently: the booking saves, the owner sees no answer, and the
// arrangement stops to ask by email. That is the pause the hold does not
// survive.
//
// Exercised through the store rather than the API because a complete restaurant
// request needs a real PayPal hold, which this harness cannot produce.
const withHints = await seed({
  requestType: "restaurant",
  partnerName: "Proa",
  fallbackChoice: "suggest",
  budgetHint: "1人 $50 くらい",
  cuisineHint: "シーフード",
});
const readBack = await getBooking(withHints.id);
check(
  readBack?.fallbackChoice === "suggest",
  "what to do about a full restaurant survives the round trip",
  `${readBack?.fallbackChoice}`,
);
check(
  readBack?.budgetHint === "1人 $50 くらい" &&
    readBack?.cuisineHint === "シーフード",
  "and so do the hints that make the one proposal a good one",
  `${readBack?.budgetHint} / ${readBack?.cuisineHint}`,
);

console.log("\n--- A booking has one name, whether or not the DB numbered it ---");

// refNo comes from a Postgres identity column, so it is ALWAYS null here and
// always null in local development. A display that assumed otherwise would look
// perfect on Vercel and print「#NaN」or「#0null」everywhere else — and the place
// it is printed is the handle a partner quotes back to us.
const { refLabel } = await import("@/lib/store");
const unnumbered = await seed({ requestType: "tour", partnerName: "Joe's Jet Ski" });
check(
  unnumbered.refNo === null && refLabel(unnumbered) === unnumbered.id,
  "with no number, a booking is named by its id",
  refLabel(unnumbered),
);
check(
  refLabel({ ...unnumbered, refNo: 12 }) === "#0012",
  "and with one, as #0012",
  refLabel({ ...unnumbered, refNo: 12 }),
);

console.log("\n--- A confirmed tour is never told it was charged ---");

// chargedAmount() used to recompute from the plan when amount was null, so a
// free arrangement was confirmed with 「お支払い: $300.00（決済確定済み）」.
const { confirmedEmail } = await import("@/lib/booking-emails");
const { chargedAmount } = await import("@/lib/store");
const confirmedTour = { ...tourRow, requestType: "tour" as const, amount: null };
const mail = confirmedEmail(confirmedTour, chargedAmount(confirmedTour));
check(
  !/\$\d/.test(mail.text),
  "tour confirmation states no dollar figure",
  mail.text.split("\n").find((l) => l.includes("お支払い")) ?? "(no payment line)",
);

console.log("\n--- Re-authorisation links are scoped, and old ones still work ---");

const {
  makeCancelToken,
  verifyCancelToken,
  makeRepayToken,
  verifyRepayToken,
} = await import("@/lib/cancel-token");

// 🔴 The literal is the point. Mixing a purpose into sign() is the obvious way
// to scope a token, and it would invalidate every cancellation link already
// sitting in a guest's inbox — a change with no local symptom whatsoever, since
// the code would keep producing and accepting its own new tokens quite happily.
// Comparing against a value computed before the change is the only thing that
// notices.
check(
  makeCancelToken("bk-stable-1") ===
    "Ymstc3RhYmxlLTE.NzQ1YTQ5MGYxMjEzMzhjMTVkNTA0MzI4YzM3NDQ4NzQ4OGIyOTljZjU0NDE1ZGU2NDNhNGFmZmM5MjczMjU3OQ",
  "cancel tokens are byte-identical to previously issued ones",
  makeCancelToken("bk-stable-1").slice(0, 24) + "…",
);
check(
  makeRepayToken("bk-stable-1") ===
    "Ymstc3RhYmxlLTE.NDllM2QxYTc0M2NiYzU1YTZjNWYwNWE2YjUzOWY1ZDMxYjRjNTNlYjdhMzhjMjRlYjQ5MGE1YWQxMzRjMmI3OA",
  "repay tokens are stable too",
  makeRepayToken("bk-stable-1").slice(0, 24) + "…",
);

// Neither link may act as the other: a cancel link must not re-authorise a
// card, and a repay link must not cancel a booking.
check(
  verifyRepayToken(makeCancelToken("bk-1")) === null,
  "a cancel link is not accepted as a repay link",
  String(verifyRepayToken(makeCancelToken("bk-1"))),
);
check(
  verifyCancelToken(makeRepayToken("bk-1")) === null,
  "a repay link is not accepted as a cancel link",
  String(verifyCancelToken(makeRepayToken("bk-1"))),
);
check(
  verifyCancelToken(makeCancelToken("bk-1")) === "bk-1" &&
    verifyRepayToken(makeRepayToken("bk-1")) === "bk-1",
  "each link still verifies under its own purpose",
  "both round-trip",
);

console.log("\n--- Who may re-enter payment at /repay ---");

// NOTE ON COVERAGE: every case below is chosen so that lib/repay.ts refuses or
// answers BEFORE it would ask PayPal whether a hold is still alive. That branch
// runs only when payment === "authorized", and exercising it here would put a
// real request on the network with the deliberately fake credentials at the top
// of this file. It is not asserted, and it is not covered by anything else.
const { loadRepayable } = await import("@/lib/repay");

check(
  (await loadRepayable("not-a-token")).ok === false,
  "a forged token is refused",
  "refused",
);

const tourRepay = await seed({ requestType: "tour", partnerName: "Joe's Jet Ski" });
check(
  (await loadRepayable(makeRepayToken(tourRepay.id))).ok === false,
  "a tour is refused (there is no fee to re-authorise)",
  "refused",
);

// 🔴 The double-charge guard: captured, but the status never moved. Sending
// this guest to /repay charges them twice for one table.
const paidRepay = await seed({ requestType: "restaurant", partnerName: "Proa" });
await setBookingPayment(paidRepay.id, {
  payment: "captured",
  paypalCaptureId: "CAP-TEST",
});
const paidCheck = await loadRepayable(makeRepayToken(paidRepay.id));
check(paidCheck.ok === false, "a captured booking is refused", "refused");
check(
  paidCheck.ok === false && paidCheck.status === 409,
  "and refused as a conflict, not a bad link",
  paidCheck.ok === false ? `HTTP ${paidCheck.status}` : "allowed",
);

// setBookingStatus is imported with the rest of the store above.
const settledRepay = await seed({ requestType: "restaurant", partnerName: "Proa" });
await setBookingStatus(settledRepay.id, "confirmed");
check(
  (await loadRepayable(makeRepayToken(settledRepay.id))).ok === false,
  "a confirmed booking is refused",
  "refused",
);

// The case /repay exists for: the hold died, the booking is still waiting.
// Seeded at $7 rather than $10 on purpose — the amount offered must come from
// the snapshot taken when the guest agreed to it, not from today's fee table.
const deadHold = await seed({
  requestType: "restaurant",
  partnerName: "Proa",
  payment: "authorized",
  amount: 7,
  paypalOrderId: "ORDER-1",
  paypalAuthorizationId: "AUTH-1",
});
await setBookingPayment(deadHold.id, { payment: "expired" });
const allowed = await loadRepayable(makeRepayToken(deadHold.id));
check(allowed.ok === true, "an expired hold may be re-authorised", "allowed");
check(
  allowed.ok === true && allowed.amount === 7,
  "at the amount quoted when the request was made",
  allowed.ok === true ? `$${allowed.amount}` : "n/a",
);

console.log("\n--- What PayPal says about the hold decides what /repay does ---");

// The branch that decides whether to put a second $10 on a card. It shipped
// wrong — CAPTURED was folded in with EXPIRED as "no hold here", so a guest
// whose payment had gone through but whose row never recorded it was shown a
// payment form and charged again. It had no test of any kind, because testing
// it meant calling PayPal.
//
// loadRepayable now takes the lookup as an argument for exactly this. The four
// answers below are what PayPal actually returns; none of them touch a network.
const stub =
  (status: string, captureId: string | null = null) =>
  async () => ({ status, captureId });

const pendingHold = await seed({
  requestType: "restaurant",
  partnerName: "Proa",
  payment: "authorized",
  amount: 10,
  paypalOrderId: "ORDER-H",
  paypalAuthorizationId: "AUTH-H",
});
const holdToken = makeRepayToken(pendingHold.id);

const live = await loadRepayable(holdToken, stub("CREATED"));
check(
  live.ok === true && live.holdIsLive === true,
  "a live hold offers no form (nothing to pay twice)",
  live.ok ? `holdIsLive=${live.holdIsLive}` : "refused",
);

const underReview = await loadRepayable(holdToken, stub("PENDING"));
check(
  underReview.ok === true && underReview.holdIsLive === true,
  "and neither does one still under review",
  underReview.ok ? `holdIsLive=${underReview.holdIsLive}` : "refused",
);

const expiredHold = await loadRepayable(holdToken, stub("EXPIRED"));
check(
  expiredHold.ok === true && expiredHold.holdIsLive === false,
  "an expired hold does offer the form",
  expiredHold.ok ? `holdIsLive=${expiredHold.holdIsLive}` : "refused",
);

// 🔴 The one that was wrong. PayPal says the money is taken; our column does
// not know yet. Offering the form here charges a second time for one table.
const alreadyPaid = await loadRepayable(
  holdToken,
  stub("CAPTURED", "CAP-FOUND"),
);
check(
  alreadyPaid.ok === false && alreadyPaid.status === 409,
  "a hold PayPal already captured is refused, not re-charged",
  alreadyPaid.ok === false ? `HTTP ${alreadyPaid.status}` : "IT OFFERED THE FORM",
);
check(
  alreadyPaid.ok === false && alreadyPaid.error.includes("二重"),
  "and says why, in the words used for the other double-charge case",
  alreadyPaid.ok === false ? alreadyPaid.error.slice(0, 24) + "…" : "n/a",
);
// Repaired on the way past: money that was taken now has a record.
const repaired = await getBooking(pendingHold.id);
check(
  repaired?.payment === "captured" && repaired?.paypalCaptureId === "CAP-FOUND",
  "and the capture it found is written back to the booking",
  `${repaired?.payment} / ${repaired?.paypalCaptureId}`,
);

// No answer at all. Guessing either way is damaging, so it asks them to return.
const noAnswer = await seed({
  requestType: "restaurant",
  partnerName: "Proa",
  payment: "authorized",
  amount: 10,
  paypalAuthorizationId: "AUTH-N",
});
const unreachable = await loadRepayable(makeRepayToken(noAnswer.id), async () => {
  throw new Error("network down");
});
check(
  unreachable.ok === false && unreachable.status === 503,
  "and an unanswerable question refuses rather than guessing",
  unreachable.ok === false ? `HTTP ${unreachable.status}` : "it guessed",
);

console.log("\n--- The refund a screen promises is the refund that happens ---");

// 🔴 A source assertion, and it is the point of this whole block.
//
// refundRateForDate is the TOUR ladder. refundDecision is the rule that knows
// what was bought. Both screens that quote a refund to a human — the guest's
// cancel page and the owner's buttons — called the ladder directly and printed
// 「返金 100%」on restaurant bookings that refund nothing.
//
// The behavioural checks in check:money all passed throughout: they measure the
// decision function, and a caller that never asks it is invisible to them. The
// only cheap way to stop this returning is to assert nobody in these two
// directories reaches for the ladder again.
for (const dir of ["cancel", "admin"]) {
  const files = await readdir(join(import.meta.dirname, "..", "src", "app", dir), {
    recursive: true,
  });
  const offenders: string[] = [];
  for (const f of files) {
    if (!/\.tsx?$/.test(String(f))) continue;
    const src = await readFile(
      join(import.meta.dirname, "..", "src", "app", dir, String(f)),
      "utf8",
    );
    // The import and the call, not the word in a comment explaining this rule.
    if (/refundRateForDate\s*\(/.test(src)) offenders.push(String(f));
  }
  check(
    offenders.length === 0,
    `src/app/${dir} quotes refunds through refundDecision only`,
    offenders.length ? `calls the tour ladder: ${offenders.join(", ")}` : "no direct ladder calls",
  );
}

// And the behaviour behind the promise, run through cancelBooking itself
// rather than through the decision function it calls. This is design §11's
// acceptance condition and nothing asserted it before.
//
// Only the zero-refund case runs here: it is the one that moves no money, so
// it needs no PayPal call. The refunds that DO move money are in the stubbed
// block that follows.
const { cancelBooking } = await import("@/lib/booking-actions");
const paidTable = await seed({
  requestType: "restaurant",
  partnerName: "Proa",
  status: "pending",
  amount: 10,
});
await setBookingPayment(paidTable.id, {
  payment: "captured",
  paypalCaptureId: "CAP-TABLE",
});
// 30 days out: the tour ladder would call this a full refund.
const cancelled = await cancelBooking(paidTable.id, "policy");
check(
  cancelled?.refund?.rate === 0,
  "cancelling a held table 30 days out refunds nothing",
  `rate ${cancelled?.refund?.rate} ($${cancelled?.refund?.amount})`,
);
check(
  (await getBooking(paidTable.id))?.payment === "captured",
  "and the fee stays captured rather than being marked refunded",
  String((await getBooking(paidTable.id))?.payment),
);

console.log("\n--- Money that DOES move, with PayPal answered by a stub ---");

// Audit #14①. The refunds that actually return money — and gate 3, a capture
// that fails — run here, with PayPal answered by the stub installed at the top
// of this file. The real lib/paypal.ts runs: token request, URL, request body,
// error parsing. Only the far end is fake. Outside this block the stub refuses
// every request.

const refundCalls = () => calls.filter((c) => c.url.includes("/refund"));

try {
  // A charter taken before the pivot, charged $170, cancelled 30 days out:
  // the ladder it was sold under says 100%.
  const charter30 = await seed({
    requestType: null,
    amount: 170,
    preferredDate: `${guamInDays(30)} 09:00`,
  });
  await setBookingStatus(charter30.id, "confirmed");
  await setBookingPayment(charter30.id, { payment: "captured", paypalCaptureId: "CAP-C30" });
  stubReply = () => new Response(JSON.stringify({ id: "REF-1", status: "COMPLETED" }), { status: 201 });
  calls.length = 0;
  const full = await cancelBooking(charter30.id, "policy");
  const r30 = refundCalls();
  check(
    full?.refund?.rate === 1 && r30.length === 1 && r30[0].url.includes("/captures/CAP-C30/refund"),
    "pre-pivot charter 30 days out: PayPal is asked to refund that capture",
    `rate ${full?.refund?.rate}, ${r30.length} refund call(s)`,
  );
  // An empty body means "refund the whole capture". A stated amount on a full
  // refund would be a second place for the figure to be wrong.
  check(r30[0]?.body === "{}", "and asks for the whole capture, not a figure", r30[0]?.body ?? "(none)");
  const after30 = await getBooking(charter30.id);
  check(
    after30?.payment === "refunded" && after30?.refundAmount === 170 && after30?.status === "cancelled",
    "and the row records refunded $170, cancelled",
    `${after30?.payment} $${after30?.refundAmount} ${after30?.status}`,
  );

  // 5 days out: 50%, and the amount sent is half of what was CHARGED.
  const charter5 = await seed({ requestType: null, amount: 170, preferredDate: `${guamInDays(5)} 09:00` });
  await setBookingStatus(charter5.id, "confirmed");
  await setBookingPayment(charter5.id, { payment: "captured", paypalCaptureId: "CAP-C5" });
  calls.length = 0;
  const half = await cancelBooking(charter5.id, "policy");
  const r5 = refundCalls();
  check(
    half?.refund?.rate === 0.5 && r5[0]?.body.includes('"value":"85.00"'),
    "pre-pivot charter 5 days out: refunds $85.00 of the $170 charged",
    r5[0]?.body ?? "(no refund call)",
  );

  // 2 days out: no refund, and PayPal is not called at all.
  const charter2 = await seed({ requestType: null, amount: 170, preferredDate: `${guamInDays(2)} 09:00` });
  await setBookingStatus(charter2.id, "confirmed");
  await setBookingPayment(charter2.id, { payment: "captured", paypalCaptureId: "CAP-C2" });
  calls.length = 0;
  await cancelBooking(charter2.id, "policy");
  check(refundCalls().length === 0, "pre-pivot charter 2 days out: no refund is requested", `${refundCalls().length} call(s)`);

  // The owner's full refund on a restaurant (our fault / the restaurant's):
  // the one path where a held table's $10 comes back.
  const tableFull = await seed({ requestType: "restaurant", partnerName: "Proa", amount: 10 });
  await setBookingStatus(tableFull.id, "confirmed");
  await setBookingPayment(tableFull.id, { payment: "captured", paypalCaptureId: "CAP-T" });
  calls.length = 0;
  const tf = await cancelBooking(tableFull.id, "full");
  check(
    tf?.refund?.rate === 1 && refundCalls().length === 1 && (await getBooking(tableFull.id))?.payment === "refunded",
    "restaurant, owner's full refund: the $10 is actually refunded",
    `rate ${tf?.refund?.rate}, ${refundCalls().length} call(s)`,
  );

  // A refund PayPal rejects must not leave the row saying it was refunded.
  const refundFails = await seed({ requestType: null, amount: 170, preferredDate: `${guamInDays(30)} 09:00` });
  await setBookingStatus(refundFails.id, "confirmed");
  await setBookingPayment(refundFails.id, { payment: "captured", paypalCaptureId: "CAP-FAIL" });
  stubReply = () => new Response(JSON.stringify({ name: "INTERNAL_SERVER_ERROR" }), { status: 500 });
  let threw = false;
  try {
    await cancelBooking(refundFails.id, "policy");
  } catch {
    threw = true;
  }
  const rf = await getBooking(refundFails.id);
  check(
    threw && rf?.payment === "captured" && rf?.status === "confirmed",
    "a refund PayPal rejects leaves the booking captured and confirmed, not refunded",
    `threw=${threw} ${rf?.payment} ${rf?.status}`,
  );

  console.log("\n--- Gate 3: a failed capture never confirms ---");

  // Declared uncovered at the top of this file since it was written. A live
  // hold, the owner presses 確定, PayPal fails the capture.
  const holdRow = await seed({ requestType: "restaurant", partnerName: "Proa", amount: 10 });
  await setBookingAuthorization(holdRow.id, { paypalOrderId: "ORD-G3", paypalAuthorizationId: "AUTH-G3" });
  stubReply = () => new Response(JSON.stringify({ name: "INTERNAL_SERVER_ERROR" }), { status: 500 });
  const g3 = await admin(holdRow.id, "confirm");
  const g3row = await getBooking(holdRow.id);
  check(
    g3.status === 502 && g3row?.status === "pending" && g3row?.payment === "authorized",
    "capture fails -> 502, still pending, hold still recorded as live",
    `HTTP ${g3.status}, ${g3row?.status}, ${g3row?.payment}`,
  );

  // The one capture failure that is not worth retrying.
  const expiredCap = await seed({ requestType: "restaurant", partnerName: "Proa", amount: 10 });
  await setBookingAuthorization(expiredCap.id, { paypalOrderId: "ORD-G3E", paypalAuthorizationId: "AUTH-G3E" });
  stubReply = () =>
    new Response(
      JSON.stringify({ name: "UNPROCESSABLE_ENTITY", details: [{ issue: "AUTHORIZATION_EXPIRED" }] }),
      { status: 422 },
    );
  const g3e = await admin(expiredCap.id, "confirm");
  const g3eRow = await getBooking(expiredCap.id);
  check(
    g3e.status === 409 && g3eRow?.status === "pending" && g3eRow?.payment === "expired",
    "capture on an expired hold -> 409, still pending, marked expired",
    `HTTP ${g3e.status}, ${g3eRow?.status}, ${g3eRow?.payment}`,
  );

  // And the success path, so the gate is known not to refuse everything.
  const okCap = await seed({ requestType: "restaurant", partnerName: "Proa", amount: 10 });
  await setBookingAuthorization(okCap.id, { paypalOrderId: "ORD-OK", paypalAuthorizationId: "AUTH-OK" });
  stubReply = () => new Response(JSON.stringify({ id: "CAP-OK", status: "COMPLETED" }), { status: 201 });
  const okRes = await admin(okCap.id, "confirm");
  const okRow = await getBooking(okCap.id);
  check(
    okRes.status === 200 && okRow?.status === "confirmed" && okRow?.payment === "captured" && okRow?.paypalCaptureId === "CAP-OK",
    "capture succeeds -> confirmed, captured, capture id saved",
    `HTTP ${okRes.status}, ${okRow?.status}, ${okRow?.payment}, ${okRow?.paypalCaptureId}`,
  );

  console.log("\n--- Gate 4: only a COMPLETED capture confirms (2026-10-15) ---");

  // The capture CALL succeeds but the capture is not money. Before gate 4 both
  // of these confirmed the booking and emailed「手配料 $10（お支払い済み）」.
  for (const capStatus of ["PENDING", "DECLINED"]) {
    const row = await seed({ requestType: "restaurant", partnerName: "Proa", amount: 10 });
    await setBookingAuthorization(row.id, { paypalOrderId: `ORD-${capStatus}`, paypalAuthorizationId: `AUTH-${capStatus}` });
    stubReply = () => new Response(JSON.stringify({ id: `CAP-${capStatus}`, status: capStatus }), { status: 201 });
    const res = await admin(row.id, "confirm");
    const after = await getBooking(row.id);
    check(
      res.status === 409 && after?.status === "pending" && after?.payment === "authorized" && !after?.paypalCaptureId,
      `capture comes back ${capStatus} -> 409, still pending, not recorded as captured`,
      `HTTP ${res.status}, ${after?.status}, ${after?.payment}, capture=${after?.paypalCaptureId ?? "none"}`,
    );
  }

  // The retry path: PayPal says the authorization was already captured. The
  // status that decides it must be the CAPTURE's (read back), not the
  // authorization's "CAPTURED", which looks like success while the capture is
  // still under review.
  let captureState = "PENDING";
  const retryRow = await seed({ requestType: "restaurant", partnerName: "Proa", amount: 10 });
  await setBookingAuthorization(retryRow.id, { paypalOrderId: "ORD-RETRY", paypalAuthorizationId: "AUTH-RETRY" });
  stubReply = (url) => {
    if (url.endsWith("/authorizations/AUTH-RETRY/capture")) {
      return new Response(
        JSON.stringify({ name: "UNPROCESSABLE_ENTITY", details: [{ issue: "AUTHORIZATION_ALREADY_CAPTURED" }] }),
        { status: 422 },
      );
    }
    if (url.endsWith("/authorizations/AUTH-RETRY")) {
      return new Response(
        JSON.stringify({ status: "CAPTURED", supplementary_data: { related_ids: { capture_ids: ["CAP-RETRY"] } } }),
        { status: 200 },
      );
    }
    if (url.endsWith("/captures/CAP-RETRY")) {
      return new Response(JSON.stringify({ id: "CAP-RETRY", status: captureState }), { status: 200 });
    }
    return new Response(JSON.stringify({ name: "NOT_STUBBED" }), { status: 500 });
  };
  const retryPending = await admin(retryRow.id, "confirm");
  const rp = await getBooking(retryRow.id);
  check(
    retryPending.status === 409 && rp?.status === "pending" && rp?.payment === "authorized",
    "already captured but the capture is PENDING -> 409, still pending",
    `HTTP ${retryPending.status}, ${rp?.status}, ${rp?.payment}`,
  );
  captureState = "COMPLETED";
  const retryDone = await admin(retryRow.id, "confirm");
  const rd = await getBooking(retryRow.id);
  check(
    retryDone.status === 200 && rd?.status === "confirmed" && rd?.payment === "captured" && rd?.paypalCaptureId === "CAP-RETRY",
    "pressing 確定 again once the capture COMPLETED -> confirmed with that capture id",
    `HTTP ${retryDone.status}, ${rd?.status}, ${rd?.payment}, ${rd?.paypalCaptureId}`,
  );
} finally {
  // Back to refusing everything.
  stubReply = null;
}

console.log("\n--- A replacement hold never loses the one it replaces ---");

// setBookingAuthorization is imported with the other store functions above.

await setBookingAuthorization(deadHold.id, {
  paypalOrderId: "ORDER-2",
  paypalAuthorizationId: "AUTH-2",
});
const after1 = await getBooking(deadHold.id);
check(
  after1?.paypalAuthorizationId === "AUTH-2" &&
    after1?.paypalOrderId === "ORDER-2",
  "both ids move together",
  `${after1?.paypalOrderId} / ${after1?.paypalAuthorizationId}`,
);
check(
  after1?.payment === "authorized",
  "and the booking is holding money again",
  String(after1?.payment),
);
check(
  JSON.stringify(after1?.previousAuthorizationIds) === JSON.stringify(["AUTH-1"]),
  "the superseded hold is kept",
  JSON.stringify(after1?.previousAuthorizationIds),
);

// Twice, because the proposal branch can outlive two holds.
await setBookingAuthorization(deadHold.id, {
  paypalOrderId: "ORDER-3",
  paypalAuthorizationId: "AUTH-3",
});
const after2 = await getBooking(deadHold.id);
check(
  JSON.stringify(after2?.previousAuthorizationIds) ===
    JSON.stringify(["AUTH-1", "AUTH-2"]),
  "and appended, not overwritten, on the next one",
  JSON.stringify(after2?.previousAuthorizationIds),
);

// The last place that can still refuse. Everything upstream checks this, which
// is exactly why the write itself has to as well.
let refusedCaptured = false;
try {
  await setBookingAuthorization(paidRepay.id, {
    paypalOrderId: "ORDER-X",
    paypalAuthorizationId: "AUTH-X",
  });
} catch {
  refusedCaptured = true;
}
check(
  refusedCaptured,
  "and the write refuses outright on a captured booking",
  refusedCaptured ? "threw" : "wrote — it would have double-charged",
);

console.log("\n--- The routes refuse the same cases ---");

const { POST: repayOrderPost } = await import(
  "@/app/api/booking/repay/create-order/route"
);
const { POST: repayPost } = await import("@/app/api/booking/repay/route");

const orderRes = await repayOrderPost(
  post("http://localhost/api/booking/repay/create-order", {
    token: makeRepayToken(paidRepay.id),
  }),
);
check(
  orderRes.status === 409,
  "create-order refuses a captured booking",
  `HTTP ${orderRes.status} (expected 409)`,
);

const finalRes = await repayPost(
  post("http://localhost/api/booking/repay", {
    token: makeRepayToken(paidRepay.id),
    paypalOrderId: "ORDER-FORGED",
  }),
);
check(
  finalRes.status === 409,
  "and so does the route that saves the hold",
  `HTTP ${finalRes.status} (expected 409)`,
);

console.log("\n--- An expired hold gives the owner somewhere to go ---");

// Gate 2 refuses the confirmation. What matters as much is that the refusal
// carries the link: without it the owner knows only that it failed, and the
// booking sits pending until someone remembers it.
const expiredRow = await seed({ requestType: "restaurant", partnerName: "Proa" });
await setBookingPayment(expiredRow.id, { payment: "expired" });
const expiredConfirm = await admin(expiredRow.id, "confirm");
const expiredBody = (await expiredConfirm.json()) as { error?: string };
check(
  expiredConfirm.status === 409,
  "confirming an expired hold is refused",
  `HTTP ${expiredConfirm.status} (expected 409)`,
);
check(
  (expiredBody.error ?? "").includes("/repay/"),
  "and the refusal hands over the re-payment link",
  (expiredBody.error ?? "").split("\n").pop() ?? "(no link)",
);

console.log("\n--- The request mail to a partner (送客メール) ---");

// The subject is the month-end reconciliation key, so it is asserted as an
// exact string rather than "contains the ref". A reordered field would pass a
// loose check and break every search the partner runs against last month.
const { partnerDispatchEmail } = await import("@/lib/booking-emails");
const dispatchMail = partnerDispatchEmail({
  ...(await seed({
    requestType: "tour",
    partnerName: "Gently Blue（ジェントリーブルー）／体験ダイビング（1ビーチダイブ）",
    name: "山田　花子",
    preferredDate: "2026-10-15 09:00",
  })),
  refNo: 12,
});
check(
  dispatchMail.subject ===
    "[Mokaru] 予約依頼 / Gently Blue（ジェントリーブルー） / 2026-10-15 / 山田 / #0012",
  "subject is the fixed reconciliation format",
  dispatchMail.subject,
);
check(
  dispatchMail.text.includes("体験ダイビング（1ビーチダイブ）"),
  "and the body says WHICH activity, not just which company",
  "activity present",
);
// The partner answers us, not the guest. The commission rests on that.
check(
  !dispatchMail.text.includes("gate-check@example.invalid") &&
    !dispatchMail.text.includes("090-0000-0000"),
  "the guest's email and phone are not given to the partner",
  "neither present",
);

const adminWith = (id: string, action: string, extra: Record<string, unknown>) =>
  adminPost(
    new Request("http://localhost/api/admin/booking", {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie: "admin=gate-check" },
      body: JSON.stringify({ id, action, ...extra }),
    }),
  );

const dispatchTour = await seed({ requestType: "tour", partnerName: "Joe's Jet Ski" });
const noAddr = await adminWith(dispatchTour.id, "dispatch", { to: "not-an-address" });
check(noAddr.status === 400, "dispatch refuses a malformed address", `HTTP ${noAddr.status} (expected 400)`);

const charterRow = await seed({ requestType: null });
const charterDispatch = await adminWith(charterRow.id, "dispatch", { to: "ops@example.invalid" });
check(
  charterDispatch.status === 409,
  "dispatch refuses a pre-pivot charter (we ran those ourselves)",
  `HTTP ${charterDispatch.status} (expected 409)`,
);

// §6-4-1: no hold, no call to the restaurant.
const restNoHoldDispatch = await seed({ requestType: "restaurant", partnerName: "Proa" });
const rd = await adminWith(restNoHoldDispatch.id, "dispatch", { to: "proa@example.invalid" });
check(rd.status === 409, "dispatch refuses a restaurant with no hold", `HTTP ${rd.status} (expected 409)`);

const rdExpired = await seed({ requestType: "restaurant", partnerName: "Proa" });
await setBookingPayment(rdExpired.id, { payment: "expired" });
const rde = await adminWith(rdExpired.id, "dispatch", { to: "proa@example.invalid" });
const rdeBody = (await rde.json()) as { error?: string };
check(
  rde.status === 409 && (rdeBody.error ?? "").includes("/repay/"),
  "and one with an expired hold, handing over the re-payment link",
  `HTTP ${rde.status}`,
);

const doneRow = await seed({ requestType: "tour", partnerName: "Joe's Jet Ski" });
await setBookingStatus(doneRow.id, "cancelled");
const doneDispatch = await adminWith(doneRow.id, "dispatch", { to: "ops@example.invalid" });
check(
  doneDispatch.status === 409,
  "dispatch refuses a booking that is no longer pending",
  `HTTP ${doneDispatch.status} (expected 409)`,
);

// RESEND_API_KEY is unset in this harness, so the send cannot succeed. That is
// exactly the case to check: sendMail never throws, and a route that ignored
// its result would tell the owner a mail had gone that never did.
const unsent = await adminWith(dispatchTour.id, "dispatch", { to: "ops@example.invalid" });
check(
  unsent.status === 502,
  "a tour passes every gate, and an unsent mail is NOT reported as sent",
  `HTTP ${unsent.status} (expected 502)`,
);

console.log("\n--- The 48-hour status mails (§8 #3) ---");

const { proposalEmail, waitingEmail } = await import("@/lib/booking-emails");

// 🔴 The two sentences design §6-4-1 depends on. Checked by content, because
// shortening this mail is exactly how either would disappear.
const suggestRow = await seed({
  requestType: "restaurant",
  partnerName: "Proa",
  fallbackChoice: "suggest",
});
// Picked where the two calendars disagree: 2026-10-13 16:00 UTC is already
// 10-14 02:00 in Guam. Two Guam days on is the 16th; counting from the UTC date
// gives the 15th — the same mistake check:money once made about refunds.
const proposal = proposalEmail(suggestRow, "Meat Street 18:30", new Date("2026-10-13T16:00:00Z"));
check(
  proposal.text.includes("10月16日"),
  "proposal deadline is two GUAM days away, not two UTC days",
  proposal.text.match(/\d+月\d+日（.）までに/)?.[0] ?? "(no deadline found)",
);
check(
  proposal.text.includes("カードのお手続きを再度お願いする場合があります") &&
    proposal.text.includes("お手続きが済んでから、お店へご予約を入れます"),
  "proposal says card details may be needed again, and booking waits for them",
  "both sentences present",
);
check(
  proposal.text.includes("まだお席は確保されていません"),
  "proposal says replying does not secure the table",
  "present",
);
check(
  !waitingEmail(suggestRow).text.includes("確定しました"),
  "the waiting mail does not read as a result",
  waitingEmail(suggestRow).subject,
);

const statusWith = (id: string, action: string, extra: Record<string, unknown> = {}) =>
  adminWith(id, action, extra);

// A guest who chose「キャンセル」for a full restaurant told us not to spend
// their money elsewhere.
const cancelChoiceRow = await seed({
  requestType: "restaurant",
  partnerName: "Proa",
  fallbackChoice: "cancel",
});
const noPropose = await statusWith(cancelChoiceRow.id, "status-proposal", { proposal: "Meat Street" });
check(
  noPropose.status === 409,
  "no proposal when the guest chose cancel-if-full",
  `HTTP ${noPropose.status} (expected 409)`,
);
const tourPropose = await statusWith(dispatchTour.id, "status-proposal", { proposal: "x" });
check(tourPropose.status === 409, "no proposal on a tour", `HTTP ${tourPropose.status} (expected 409)`);
const emptyPropose = await statusWith(suggestRow.id, "status-proposal", { proposal: "  " });
check(emptyPropose.status === 400, "no proposal without naming the alternative", `HTTP ${emptyPropose.status} (expected 400)`);
const charterStatus = await statusWith(charterRow.id, "status-waiting");
check(charterStatus.status === 409, "no status mail on a pre-pivot charter", `HTTP ${charterStatus.status} (expected 409)`);
const waitUnsent = await statusWith(suggestRow.id, "status-waiting");
check(
  waitUnsent.status === 502,
  "a status mail that did not go is not reported as sent",
  `HTTP ${waitUnsent.status} (expected 502)`,
);

console.log("\n--- Confirming on the proposed restaurant ---");

// 🔴 confirmedEmail reads partnerName. Before this, accepting a proposal
// confirmed the guest onto the restaurant that had just said it was full.
const venueOnTour = await adminWith(dispatchTour.id, "confirm", { venue: "Somewhere" });
check(
  venueOnTour.status === 409,
  "a venue change is refused outside the proposal branch",
  `HTTP ${venueOnTour.status} (expected 409)`,
);
// The tour row must not have been confirmed by that refused request.
check(
  (await getBooking(dispatchTour.id))?.status === "pending",
  "and the refused request confirmed nothing",
  (await getBooking(dispatchTour.id))?.status ?? "(missing)",
);
// The write itself, and what the guest is then told. The capture path needs
// PayPal, so the store write and the email are checked directly.
const { setBookingPartnerName } = await import("@/lib/store");
await setBookingPartnerName(suggestRow.id, "Meat Street");
const moved = await getBooking(suggestRow.id);
check(
  moved?.partnerName === "Meat Street" &&
    confirmedEmail(moved, 10).text.includes("Meat Street") &&
    !confirmedEmail(moved, 10).text.includes("Proa"),
  "the confirmation names the restaurant booked, not the one that was full",
  moved?.partnerName ?? "(missing)",
);

console.log("\n--- Day-before reminders ---");

// Owner request 2026-09-17: reduce no-shows. The rule under test is "every
// confirmed booking for tomorrow gets exactly one reminder, and nothing else
// gets one".
const { GET: remindersGet } = await import("@/app/api/cron/reminders/route");
const { reminderEmail } = await import("@/lib/booking-emails");
const tomorrow = guamInDays(1);

const remTour = await seed({ requestType: "tour", partnerName: "Joe's Jet Ski", preferredDate: `${tomorrow} 10:00` });
await setBookingStatus(remTour.id, "confirmed");
const remTable = await seed({ requestType: "restaurant", partnerName: "Proa", preferredDate: `${tomorrow} 18:30` });
await setBookingStatus(remTable.id, "confirmed");
const remPending = await seed({ requestType: "tour", partnerName: "Joe's Jet Ski", preferredDate: `${tomorrow} 10:00` });
const remCancelled = await seed({ requestType: "tour", partnerName: "Joe's Jet Ski", preferredDate: `${tomorrow} 10:00` });
await setBookingStatus(remCancelled.id, "cancelled");
const remLater = await seed({ requestType: "tour", partnerName: "Joe's Jet Ski", preferredDate: `${guamInDays(2)} 10:00` });
await setBookingStatus(remLater.id, "confirmed");
const remCharter = await seed({ requestType: null, preferredDate: `${tomorrow} 09:00` });
await setBookingStatus(remCharter.id, "confirmed");

const firstRun = await remindersGet(new Request("http://localhost/api/cron/reminders"));
const firstBody = (await firstRun.json()) as { day?: string; sent?: number; failed?: number; alreadySent?: number };
const claimed = async (id: string) => (await getBooking(id))?.reminderSentAt != null;
check(
  firstBody.day === tomorrow && (await claimed(remTour.id)) && (await claimed(remTable.id)),
  "both confirmed bookings for tomorrow (tour and restaurant) are reminded",
  `day ${firstBody.day}, sent ${firstBody.sent}, failed ${firstBody.failed}`,
);
check(
  !(await claimed(remPending.id)) && !(await claimed(remCancelled.id)) &&
    !(await claimed(remLater.id)) && !(await claimed(remCharter.id)),
  "pending, cancelled, the day after, and pre-pivot charters are not",
  "none claimed",
);
// RESEND is unset here, so the mail cannot go. The row is still claimed: a
// failed send must not become a second reminder on the next run. It is
// reported, so the owner's summary can list it.
check(
  firstBody.failed === 2,
  "an unsent reminder is reported as failed, not as sent",
  `failed ${firstBody.failed}`,
);

// 🔴 The one that matters: run it again.
const secondRun = await remindersGet(new Request("http://localhost/api/cron/reminders"));
const secondBody = (await secondRun.json()) as { sent?: number; failed?: number; alreadySent?: number };
check(
  secondBody.sent === 0 && secondBody.failed === 0 && secondBody.alreadySent === 2,
  "a second run sends nobody a second reminder",
  `sent ${secondBody.sent}, failed ${secondBody.failed}, already ${secondBody.alreadySent}`,
);

process.env.CRON_SECRET = "gate-cron-secret";
const noAuth = await remindersGet(new Request("http://localhost/api/cron/reminders"));
check(noAuth.status === 401, "with CRON_SECRET set, a call without it is refused", `HTTP ${noAuth.status}`);
delete process.env.CRON_SECRET;

const tourMail = reminderEmail(remTour, "https://example.invalid/cancel/x");
const tableMail = reminderEmail(remTable, "https://example.invalid/cancel/x");
check(
  tourMail.text.includes("https://example.invalid/cancel/x") && tableMail.text.includes("https://example.invalid/cancel/x"),
  "every reminder carries the cancellation link",
  "present in both",
);
// 2026-09-18: the owner confirmed with both operators that a guest is never
// charged for cancelling a partner tour. This assertion used to read "no
// reminder states a cancellation fee" — it failed the moment the confirmed
// terms went in, which is the guard doing its job. The contract changed
// because the fact did, not because the check was inconvenient.
check(
  tourMail.text.includes("キャンセル料は発生しません"),
  "the tour reminder says there is no cancellation fee",
  "stated",
);
// 🔴 The separation, and the reason this file asserts it. The restaurant's $10
// IS kept once the table is booked. "キャンセル料は発生しません" reaching a
// restaurant mail would promise a refund we do not give — the same shape as the
// tour refund ladder leaking into restaurant wording (design §9-6).
check(
  !tableMail.text.includes("キャンセル料は発生しません"),
  "the restaurant reminder does NOT claim there is no fee",
  "absent",
);
// Neither mail names a figure: the tour has none, and the restaurant's $10 was
// already taken, so quoting it here would read as a further charge.
check(
  !/\$\d/.test(tourMail.text) && !/\$\d/.test(tableMail.text),
  "no reminder states an amount",
  "none stated",
);
check(
  tableMail.text.includes("お店へのキャンセルのご連絡は当社が代行します"),
  "the restaurant reminder says we tell the restaurant",
  "present",
);

// --- The same separation in the confirmation mail -------------------------
// confirmedEmail has three branches (restaurant / legacy charter / partner
// tour) and only the last one may carry the partner terms.
const confTour = confirmedEmail(
  { ...remTour, partnerName: "Joe's Jet Ski" } as typeof remTour,
  0,
);
const confTable = confirmedEmail(
  { ...remTable, partnerName: "Meat Street" } as typeof remTable,
  10,
);
const confLegacy = confirmedEmail(
  { ...remTour, requestType: null, partnerName: "" } as typeof remTour,
  170,
);
check(
  confTour.text.includes("キャンセル料は発生しません") &&
    confTour.text.includes("3日前までにご連絡ください"),
  "the tour confirmation carries the confirmed partner terms",
  "fee and notice period both stated",
);
check(
  !confTable.text.includes("キャンセル料は発生しません"),
  "the restaurant confirmation does NOT claim there is no fee",
  "absent",
);
// The pre-pivot charter keeps its own ladder (8日以上=100% / 7〜4日=50% /
// 3日前以降=0%). Telling those guests there is no fee would contradict the
// policy they actually agreed to, and they are still travelling until 9/30.
check(
  !confLegacy.text.includes("キャンセル料は発生しません"),
  "the legacy charter confirmation does NOT claim there is no fee",
  "absent",
);

console.log("\n--- Arrange: the non-partner tour enquiry, $25 (2026-10-19) ---");

// The third kind of request, and the only one charged when it fails. Design:
// MokaruGuam/arrange-design.md. What is asserted here is the money: held on
// request, captured by「1回目の報告を送った」(never by 確定), released if
// cancelled before that, never refunded by policy after it — and never told
// 「お手配が完了しました」.
{
  const { amountForRequest } = await import("@/lib/pricing");
  const { refundDecision } = await import("@/lib/refund-policy");
  const { firstReportEmail, declinedEmail, cancelledEmail, waitingEmail } = await import(
    "@/lib/booking-emails"
  );

  const fee = amountForRequest("arrange", null, 4, requestDate);
  check(fee?.amount === 25, "arrange is priced at a flat $25", `amount ${fee?.amount}`);
  check(
    amountForRequest("arrange", null, 7, requestDate)?.amount === 25,
    "and the price does not scale with the party",
    "7 guests -> $25",
  );
  check(
    refundDecision("arrange", `${guamInDays(60)} 09:00`, "policy").rate === 0 &&
      refundDecision("arrange", `${guamInDays(60)} 09:00`, "full").rate === 1,
    "after capture: no policy refund however far out; the owner's full refund still works",
    "policy 0, full 1",
  );

  // --- the request route ---------------------------------------------------
  const before = (await listBookings()).length;
  const arrangeBase = {
    ...baseRequest,
    requestType: "arrange",
    partnerName: "Example Dolphin Tours",
    arrangeAccepted: true,
  };
  const noName = await bookingPost(
    post("http://localhost/api/booking", { ...arrangeBase, partnerName: "" }),
  );
  check(noName.status === 400, "arrange with nothing to ask about is refused", `HTTP ${noName.status} (expected 400)`);
  const noTick = await bookingPost(
    post("http://localhost/api/booking", { ...arrangeBase, arrangeAccepted: undefined }),
  );
  check(
    noTick.status === 400,
    "arrange without the「取れなくても$25」tick is refused (gate 0c)",
    `HTTP ${noTick.status} (expected 400)`,
  );
  const arrangeNoHold = await bookingPost(post("http://localhost/api/booking", arrangeBase));
  check(
    arrangeNoHold.status === 402,
    "arrange, complete but no hold -> 402 (gate 1 covers it like a restaurant)",
    `HTTP ${arrangeNoHold.status} (expected 402)`,
  );
  check(
    (await listBookings()).length === before,
    "and none of the refused arrange requests was saved",
    `${(await listBookings()).length - before} new row(s)`,
  );

  // --- the admin buttons -----------------------------------------------------
  const arrNoHold = await seed({ requestType: "arrange", partnerName: "Example Dolphin Tours", amount: 25 });
  const repNoHold = await admin(arrNoHold.id, "report");
  check(repNoHold.status === 409, "arrange, no hold, 報告ボタン -> 409 (gate 2)", `HTTP ${repNoHold.status}`);

  const arrConfirm = await seed({ requestType: "arrange", partnerName: "Example Dolphin Tours", amount: 25 });
  await setBookingAuthorization(arrConfirm.id, { paypalOrderId: "ORD-ARR-C", paypalAuthorizationId: "AUTH-ARR-C" });
  const confirmOnArrange = await admin(arrConfirm.id, "confirm");
  check(
    confirmOnArrange.status === 409 && (await getBooking(arrConfirm.id))?.payment === "authorized",
    "「確定」is refused on arrange, and nothing is captured",
    `HTTP ${confirmOnArrange.status}`,
  );

  const tableForReport = await seed({ requestType: "restaurant", partnerName: "Proa", amount: 10 });
  await setBookingAuthorization(tableForReport.id, { paypalOrderId: "ORD-T-R", paypalAuthorizationId: "AUTH-T-R" });
  const reportOnTable = await admin(tableForReport.id, "report");
  check(
    reportOnTable.status === 409 && (await getBooking(tableForReport.id))?.payment === "authorized",
    "「1回目の報告を送った」is refused on a restaurant",
    `HTTP ${reportOnTable.status}`,
  );

  const dispatchArrange = await adminPost(
    new Request("http://localhost/api/admin/booking", {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie: "admin=gate-check" },
      body: JSON.stringify({ id: arrConfirm.id, action: "dispatch", to: "ops@example.invalid" }),
    }),
  );
  check(
    dispatchArrange.status === 409,
    "arrange has no 送客メール (the owner enquires by hand from Gmail)",
    `HTTP ${dispatchArrange.status}`,
  );

  // --- money that moves, PayPal stubbed --------------------------------------
  try {
    // Report with a live hold: captured, confirmed.
    stubReply = () => new Response(JSON.stringify({ id: "CAP-ARR", status: "COMPLETED" }), { status: 201 });
    calls.length = 0;
    const rep = await admin(arrConfirm.id, "report");
    const repRow = await getBooking(arrConfirm.id);
    check(
      rep.status === 200 && repRow?.status === "confirmed" && repRow?.payment === "captured" &&
        repRow?.paypalCaptureId === "CAP-ARR" &&
        calls.some((c) => c.url.includes("/authorizations/AUTH-ARR-C/capture")),
      "報告ボタン with a live hold -> the $25 is captured and the row confirmed",
      `HTTP ${rep.status}, ${repRow?.status}, ${repRow?.payment}, ${repRow?.paypalCaptureId}`,
    );

    // A PENDING capture is not money here either (gate 4).
    const arrPending = await seed({ requestType: "arrange", partnerName: "Example Dolphin Tours", amount: 25 });
    await setBookingAuthorization(arrPending.id, { paypalOrderId: "ORD-ARR-P", paypalAuthorizationId: "AUTH-ARR-P" });
    stubReply = () => new Response(JSON.stringify({ id: "CAP-ARR-P", status: "PENDING" }), { status: 201 });
    const repPending = await admin(arrPending.id, "report");
    const pRow = await getBooking(arrPending.id);
    check(
      repPending.status === 409 && pRow?.status === "pending" && pRow?.payment === "authorized",
      "報告ボタン, capture PENDING -> 409, still pending (gate 4 applies to arrange)",
      `HTTP ${repPending.status}, ${pRow?.status}, ${pRow?.payment}`,
    );

    // Cancelled before the first report: the hold is voided, nothing charged.
    const arrEarly = await seed({ requestType: "arrange", partnerName: "Example Dolphin Tours", amount: 25 });
    await setBookingAuthorization(arrEarly.id, { paypalOrderId: "ORD-ARR-E", paypalAuthorizationId: "AUTH-ARR-E" });
    stubReply = () => new Response(null, { status: 204 });
    calls.length = 0;
    const early = await cancelBooking(arrEarly.id, "policy");
    const eRow = await getBooking(arrEarly.id);
    check(
      eRow?.payment === "voided" && eRow?.status === "cancelled" &&
        calls.some((c) => c.url.includes("/authorizations/AUTH-ARR-E/void")) &&
        !calls.some((c) => c.url.includes("/capture") || c.url.includes("/refund")) &&
        early?.refund?.amount === 0,
      "cancelled before the first report -> hold voided, nothing captured or refunded",
      `${eRow?.payment} ${eRow?.status}, ${calls.length} call(s)`,
    );

    // Cancelled after the first report: no refund call, the $25 stands.
    calls.length = 0;
    stubReply = () => new Response(JSON.stringify({ id: "REF-ARR", status: "COMPLETED" }), { status: 201 });
    const late = await cancelBooking(arrConfirm.id, "policy");
    const lRow = await getBooking(arrConfirm.id);
    check(
      late?.refund?.rate === 0 && refundCalls().length === 0 && lRow?.payment === "captured" && lRow?.status === "cancelled",
      "cancelled after the first report -> no refund requested, still captured",
      `rate ${late?.refund?.rate}, ${refundCalls().length} refund call(s), ${lRow?.payment}`,
    );
    const lateMail = cancelledEmail(lRow!, late?.refund ?? null);
    check(
      lateMail.text.includes("1回目のご報告をお送りしたあと") && !lateMail.text.includes("実施日の3日前"),
      "and the cancellation mail cites the first report, not the tour ladder",
      "present / absent",
    );
  } finally {
    stubReply = null;
  }

  // --- what the guest is told -------------------------------------------------
  const arrRow = await seed({ requestType: "arrange", partnerName: "Example Dolphin Tours", amount: 25 });
  const report = firstReportEmail(arrRow, 25);
  check(
    !report.subject.includes("お手配が完了") && !report.text.includes("お手配が完了") &&
      report.text.includes("ご予約の成立を保証するものではない"),
    "the report mail never says「お手配が完了」and says the booking is not guaranteed",
    report.subject,
  );
  check(
    !confirmedEmail(arrRow, 25).subject.includes("お手配が完了"),
    "confirmedEmail on an arrange row falls back to the report mail",
    confirmedEmail(arrRow, 25).subject,
  );
  check(
    declinedEmail(arrRow).text.includes("代行料はいただきません"),
    "an arrange decline says the $25 is not charged",
    "present",
  );
  check(
    !waitingEmail(arrRow).text.includes("当社へのお支払いはございません"),
    "the waiting mail does not tell an arrange guest there is nothing to pay",
    "absent",
  );

  // --- no day-before reminder: arrange "confirmed" is not a booked tour --------
  const arrTomorrow = await seed({
    requestType: "arrange",
    partnerName: "Example Dolphin Tours",
    preferredDate: `${guamInDays(1)} 09:00`,
  });
  await setBookingStatus(arrTomorrow.id, "confirmed");
  await remindersGet(new Request("http://localhost/api/cron/reminders"));
  check(
    (await getBooking(arrTomorrow.id))?.reminderSentAt == null,
    "a reported arrange request dated tomorrow gets no「明日のご予約」reminder",
    "not claimed",
  );

  // --- the pages stopped promising it for free --------------------------------
  const plansSource = await readFile(
    join(import.meta.dirname, "..", "src", "app", "plans", "page.tsx"),
    "utf8",
  );
  check(
    !plansSource.includes("可能な範囲でお手配します"),
    "/plans no longer offers non-partner tours for free",
    "the 2026-09-18 open item #6",
  );
  const legalSource = await readFile(
    join(import.meta.dirname, "..", "src", "app", "legal", "page.tsx"),
    "utf8",
  );
  check(
    legalSource.includes("ご予約の成立を保証するものではありません"),
    "/legal states the booking is not guaranteed (what the fee rests on)",
    "present",
  );
  check(
    /arrangeAccepted:\s*isArrange \? arrangeAccepted : false/.test(formSource),
    "the form sends the guest's tick, not a constant",
    "readForm() fills arrangeAccepted from the checkbox",
  );
}

console.log("\n--- A payment that does not go through reaches the owner (2026-12-26) ---");

// A guest told us the payment system was down and we had no trace of it. These
// run the real routes with PayPal answering badly, and read the mail that
// Resend is asked to send. Each guest has their own address because the alert
// is de-duplicated per address.
{
  const { rename, mkdir, rmdir } = await import("node:fs/promises");
  const { POST: orderPost } = await import("@/app/api/paypal/create-order/route");
  const { POST: failedPost } = await import("@/app/api/payment-failed/route");
  type Mail = { to: string | string[]; subject: string; text: string; reply_to?: string | string[] };
  const isAlert = (m: Mail) => m.subject.includes("決済");
  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status });
  const order = json.bind(null, { id: "O", status: "APPROVED", purchase_units: [{ amount: { value: "10.00" } }] });
  const authorized = (status: string) =>
    json({ purchase_units: [{ payments: { authorizations: [{ id: "AUTH-T", status }] } }] }, 201);
  const refused = (issue: string, status = 422) =>
    json({ name: "UNPROCESSABLE_ENTITY", details: [{ issue }] }, status);

  let mails: Mail[] = [];
  mailbox = (m) => mails.push(m as Mail);
  process.env.RESEND_API_KEY = "re_check_gates_not_a_key";
  const request = (who: string, over: Record<string, unknown> = {}) =>
    bookingPost(
      post("http://localhost/api/booking", {
        ...baseRequest,
        email: `${who}@example.invalid`,
        requestType: "restaurant",
        partnerName: "Proa",
        fallbackChoice: "cancel",
        paypalOrderId: `ORDER-${who}`,
        ...over,
      }),
    );
  // PayPal says the order is fine and then answers the authorize call with `reply`.
  const onAuthorize = (reply: () => Response) => (url: string) =>
    url.endsWith("/authorize") ? reply() : order();

  try {
    // Order creation fails.
    stubReply = () => refused("PAYEE_ACCOUNT_RESTRICTED");
    const contact = { name: "検証 太郎", email: "order@example.invalid", phone: "090-1", partnerName: "Proa" };
    const makeOrder = () =>
      orderPost(post("http://localhost/api/paypal/create-order", { requestType: "restaurant", guests: 2, contact }));
    const o1 = await makeOrder();
    const o1Body = await o1.json();
    check(
      o1.status === 502 && o1Body.reported === true && mails.length === 1 && isAlert(mails[0]) &&
        mails[0].text.includes("制限がかかっています") && mails[0].text.includes("PAYEE_ACCOUNT_RESTRICTED"),
      "order creation refused -> owner is mailed, with PayPal's reason",
      `HTTP ${o1.status}, reported=${o1Body.reported}, ${mails.length} mail(s)`,
    );
    check(
      String(mails[0]?.to) === "tour@mokaruguam.com" && String(mails[0]?.reply_to) === "order@example.invalid" &&
        mails[0].text.includes("検証 太郎") && mails[0].text.includes("発生していません"),
      "and it names the guest, replies to them, and says no money is held",
      `to ${mails[0]?.to}, reply-to ${mails[0]?.reply_to}`,
    );
    await makeOrder();
    check(mails.length === 1, "pressing the button again does not mail again", `${mails.length} mail(s)`);

    // The hold: every way it can fail, and what each says about the money.
    for (const [who, reply, status, words] of [
      ["denied", () => authorized("DENIED"), 402, ["DENIED", "発生していません"]],
      ["pending", () => authorized("PENDING"), 402, ["審査中", "成立している可能性", "AUTH-T"]],
      ["declined", () => refused("INSTRUMENT_DECLINED"), 502, ["カードを断りました", "発生していません"]],
      ["already", () => refused("ORDER_ALREADY_AUTHORIZED"), 502, ["成立している可能性"]],
      ["paypal500", () => refused("INTERNAL_ERROR", 500), 502, ["成立している可能性"]],
      ["timeout", () => { throw new Error("socket hang up"); }, 502, ["応答がありません", "成立している可能性"]],
    ] as [string, () => Response, number, string[]][]) {
      mails = [];
      stubReply = onAuthorize(reply);
      const res = await request(who);
      const data = await res.json();
      check(
        res.status === status && data.reported === true && mails.length === 1 && isAlert(mails[0]) &&
          words.every((w) => mails[0].text.includes(w)) && mails[0].text.includes(`ORDER-${who}`),
        `hold ${who} -> mailed, money line correct`,
        `HTTP ${res.status}, ${mails.length} mail(s), ${mails[0]?.subject ?? "-"}`,
      );
    }

    // PayPal never got as far as the hold, so a dead connection here is not
    // "maybe held".
    mails = [];
    stubReply = () => { throw new Error("socket hang up"); };
    await request("unread");
    check(
      mails.length === 1 && mails[0].text.includes("発生していません") && !mails[0].text.includes("可能性があります"),
      "order could not even be read -> says nothing is held",
      mails[0]?.subject ?? "(no mail)",
    );

    // The hold worked and the row did not save. A directory where the file goes
    // makes the write fail for real.
    for (const [who, voidReply, words] of [
      ["released", () => new Response(null, { status: 204 }), ["自動で解除しました"]],
      ["stuck", () => refused("INTERNAL_ERROR", 500), ["お預かりが残っています", "AUTH-T"]],
    ] as [string, () => Response, string[]][]) {
      mails = [];
      stubReply = (url) =>
        url.endsWith("/void") ? voidReply() : url.endsWith("/authorize") ? authorized("CREATED") : order();
      await rename(".data/db.json", ".data/db.keep");
      await mkdir(".data/db.json");
      let status = 0;
      try {
        status = (await request(who)).status;
      } finally {
        await rmdir(".data/db.json");
        await rename(".data/db.keep", ".data/db.json");
      }
      check(
        status === 503 && mails.length === 1 && words.every((w) => mails[0].text.includes(w)),
        `held but not saved, void ${who} -> mailed`,
        `HTTP ${status}, ${mails.length} mail(s), ${mails[0]?.subject ?? "-"}`,
      );
    }

    // A success must stay silent, or the alert means nothing.
    mails = [];
    stubReply = onAuthorize(() => authorized("CREATED"));
    const good = await request("good");
    check(
      good.status === 200 && mails.length === 2 && !mails.some(isAlert),
      "a payment that works sends the usual two mails and no alert",
      `HTTP ${good.status}, ${mails.map((m) => m.subject).join(" | ")}`,
    );

    // /repay, where the booking already exists.
    const waiting = await seed({
      requestType: "restaurant", partnerName: "Proa", amount: 10, email: "repay@example.invalid",
    });
    mails = [];
    stubReply = onAuthorize(() => refused("INSTRUMENT_DECLINED"));
    const rp = await repayPost(
      post("http://localhost/api/booking/repay", { token: makeRepayToken(waiting.id), paypalOrderId: "ORDER-RP" }),
    );
    check(
      rp.status === 502 && mails.length === 1 && mails[0].text.includes("やり直し") && mails[0].text.includes("受付番号"),
      "/repay hold refused -> mailed with the reference number",
      `HTTP ${rp.status}, ${mails.length} mail(s)`,
    );
    mails = [];
    stubReply = () => refused("INTERNAL_ERROR", 500);
    const ro = await repayOrderPost(
      post("http://localhost/api/booking/repay/create-order", { token: makeRepayToken(waiting.id) }),
    );
    check(ro.status === 502 && mails.length === 1, "/repay order refused -> mailed", `HTTP ${ro.status}, ${mails.length} mail(s)`);

    // The browser's reports.
    const browser = async (body: unknown) => {
      mails = [];
      const res = await failedPost(post("http://localhost/api/payment-failed", body));
      return res.status;
    };
    await browser({ stage: "cancel", name: "検証", email: "cancel@example.invalid", requestType: "restaurant" });
    check(
      mails.length === 1 && mails[0].subject.startsWith("【決済が中断されました】") && mails[0].text.includes("区別できません"),
      "PayPal window closed -> mailed as an interruption, not as an error",
      mails[0]?.subject ?? "(no mail)",
    );
    await browser({ stage: "load", email: "load@example.invalid", detail: "PayPal SDK failed to load" });
    check(mails.length === 1 && mails[0].text.includes("SDK failed to load"), "buttons did not load -> mailed", mails[0]?.subject ?? "(no mail)");
    await browser({ stage: "submit", email: "submit@example.invalid", orderId: "ORDER-S" });
    check(mails.length === 1 && mails[0].text.includes("成立している可能性"), "approved but no answer -> says to check PayPal", mails[0]?.subject ?? "(no mail)");
    await browser({ stage: "load", token: makeRepayToken(waiting.id) });
    check(mails.length === 1 && mails[0].text.includes("repay@example.invalid"), "from /repay the guest is looked up from the link", mails[0]?.subject ?? "(no mail)");

    // It is a public address, so what it refuses matters as much.
    for (const [label, body] of [
      ["an unknown stage", { stage: "constructor", email: "x1@example.invalid" }],
      ["a forged /repay link", { stage: "load", token: "forged.token" }],
      ["something that is not an object", "hello"],
    ] as [string, unknown][]) {
      const s = await browser(body);
      check(s === 200 && mails.length === 0, `${label} -> no mail, same answer`, `HTTP ${s}, ${mails.length} mail(s)`);
    }
    await browser({ stage: "load", name: "あ\r\nBcc: x@example.invalid", email: "not an address" });
    check(
      mails.length === 1 && !/[\r\n]/.test(mails[0].subject) && !String(mails[0].reply_to).includes("not an"),
      "a line break in a name, or a bad address, cannot shape the mail",
      JSON.stringify(mails[0]?.subject),
    );

    // The cap. Different guests each time, so only the ceiling can stop it.
    let sent = 0;
    for (let i = 0; i < 30; i++) {
      await browser({ stage: "submit", email: `flood${i}@example.invalid`, orderId: `F-${i}` });
      sent += mails.length;
    }
    check(sent > 0 && sent < 20, "a flood of browser reports stops at the hourly cap", `${sent} of 30 mailed`);
    mails = [];
    stubReply = onAuthorize(() => refused("INTERNAL_ERROR", 500));
    await request("aftercap");
    check(mails.length === 1, "but a hold the server says may exist still gets through", `${mails.length} mail(s)`);
  } finally {
    stubReply = null;
    mailbox = null;
    delete process.env.RESEND_API_KEY;
  }

  // The browser side has no DOM to run in here, so its wiring is read.
  const checkout = await readFile(join(import.meta.dirname, "..", "src", "components", "PaypalCheckout.tsx"), "utf8");
  check(
    /onFailure\?\.\("paypal"/.test(checkout) && /onFailure\?\.\("cancel"/.test(checkout) && /onFailure\?\.\("load"/.test(checkout) &&
      /onFailure=\{reportFailure\}/.test(formSource) && (formSource.match(/reportFailure\("submit"/g) ?? []).length === 2,
    "the form reports load, PayPal, cancel and submit failures",
    "PaypalCheckout -> BookingForm -> /api/payment-failed",
  );
}

console.log("\n--- A failed email is reported as failed (2026-10-15) ---");

// Resend never throws: a bad key, an unverified domain and a dead network all
// come back as `{ error }`. Here the network is dead — the fetch stub refuses
// anything outside the PayPal sandbox — so Resend returns an error object, and
// sendMail must report it. Before 2026-10-15 it reported delivered: true, and
// so did every route built on it.
{
  const { sendMail } = await import("@/lib/email");
  process.env.RESEND_API_KEY = "re_check_gates_not_a_key";
  try {
    const r = await sendMail({ to: "gate-check@example.invalid", subject: "x", text: "x" });
    check(r.delivered === false, "sendMail with an unreachable Resend -> delivered: false", `delivered=${r.delivered}`);

    // And the request route passes that through to the guest's screen.
    const res = await bookingPost(
      new Request("http://localhost/api/booking", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-forwarded-for": "10.0.0.250" },
        body: JSON.stringify({
          requestType: "tour",
          partnerName: "Joe's Jet Ski",
          name: "検証",
          email: "gate-check@example.invalid",
          phone: "090-0000-0000",
          preferredDate: requestDate,
          hotel: "未定",
          adults: 2,
          children4to11: 0,
          children0to3: 0,
        }),
      }),
    );
    const data = await res.json();
    check(
      res.status === 200 && data.delivered === false && data.ownerNotified === false && typeof data.ref === "string" && data.ref !== "",
      "request saved but mail failed -> delivered:false, ownerNotified:false, ref returned",
      `HTTP ${res.status}, delivered=${data.delivered}, ownerNotified=${data.ownerNotified}, ref=${data.ref}`,
    );
  } finally {
    delete process.env.RESEND_API_KEY;
  }
}

console.log(failed === 0 ? "\nALL PASS" : `\n${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
