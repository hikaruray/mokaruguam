import { CONTACT_EMAIL, SITE_URL } from "@/lib/config";
import { sendMail } from "@/lib/email";
import { addBooking, refLabel } from "@/lib/store";
import { PLANS, amountForRequest } from "@/lib/pricing";
import {
  isRequestType,
  isPaidRequest,
  REQUEST_TYPE_LABEL,
  ARRANGE_MAX_EXCHANGES,
} from "@/lib/request-types";
import {
  authorizeOrder,
  voidAuthorization,
  getOrder,
  isPaypalConfigured,
  type PaypalOrder,
} from "@/lib/paypal";
import { cancelUrl } from "@/lib/cancel-token";
import { isBot, validateBooking, rateLimit, clientIp } from "@/lib/spam";
import {
  reportPaymentFailure,
  describePaypalError,
  moneyAfterAuthorizeError,
  type MoneyState,
} from "@/lib/payment-alert";

// Receives a booking REQUEST.
//
// Two modes:
//   • Request-only (no PayPal env, or no paypalOrderId) — saves the request and
//     emails the business, exactly as before. payment stays "none".
//   • With PayPal — the buyer has approved an AUTHORIZE order on the client.
//     We verify the order amount server-side, move it to an authorization
//     (a hold, not a charge), and save the booking as payment="authorized"
//     with the order + authorization ids. Capture happens later on 予約確定.
export async function POST(request: Request) {
  let body: {
    // "tour" | "restaurant" | "arrange". Never defaulted here — see amountForRequest.
    requestType?: string;
    // Arrange only: the guest ticked that they understood the $25 is charged
    // whether or not a booking comes of it. See gate 0c.
    arrangeAccepted?: boolean;
    // The partner operator, or the restaurant (first choice).
    partnerName?: string;
    // Restaurant only: what to do if that first choice is full, and the hints
    // used to make an alternative proposal a good one.
    fallbackChoice?: string;
    budgetHint?: string;
    cuisineHint?: string;
    name?: string;
    email?: string;
    phone?: string;
    planId?: string;
    preferredDate?: string;
    hotel?: string;
    guests?: number;
    adults?: number;
    children4to11?: number;
    children0to3?: number;
    spots?: string;
    notes?: string;
    paypalOrderId?: string;
    mg_field_2?: string; // honeypot — see isBot() for why it is named this
  };

  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "リクエストが不正です。" }, { status: 400 });
  }

  // Honeypot: a bot filled the hidden field. Pretend success so it doesn't
  // retry, but save nothing and send nothing.
  //
  // 🔴 Never drop a request that carries an approved PayPal order.
  //
  // A bot cannot produce one: it is minted by our server and only becomes an
  // approved order after a human completes PayPal's own flow. So its presence
  // is proof of a real guest — and on the restaurant path, a guest who has
  // ALREADY approved paying $10 by the time execution reaches this line. The
  // silent drop then leaves them certain they paid and booked, and us with no
  // request, no record and nothing to act on. Let it through to the real gates.
  if (isBot(body) && !body.paypalOrderId) {
    // 🔴 And say so. Autofill can trip this on a real person, and until now
    // that produced no evidence anywhere — the guest saw a success screen and
    // the booking simply never existed. Without a line in the log there is no
    // way to learn it is happening.
    console.error("[honeypot] dropped a booking request", {
      requestType: body.requestType,
      email: body.email,
      hasPaypalOrder: false,
    });
    return Response.json({ ok: true, delivered: false, authorized: false });
  }

  // Best-effort per-IP throttle against rapid spam submissions.
  if (!rateLimit(`booking:${clientIp(request)}`)) {
    return Response.json(
      { error: "送信が続けて行われました。しばらくおいて再度お試しください。" },
      { status: 429 },
    );
  }

  // Participant breakdown (adults + children). The total headcount is what
  // drives price/capacity, so recompute it server-side and make it authoritative.
  const adults = Number(body.adults ?? 0);
  const children4to11 = Number(body.children4to11 ?? 0);
  const children0to3 = Number(body.children0to3 ?? 0);
  const hasBreakdown =
    body.adults !== undefined ||
    body.children4to11 !== undefined ||
    body.children0to3 !== undefined;
  if (hasBreakdown) body.guests = adults + children4to11 + children0to3;
  const guestBreakdown = hasBreakdown
    ? `大人${adults}名` +
      (children4to11 > 0 ? `・子供(4-11歳)${children4to11}名` : "") +
      (children0to3 > 0 ? `・子供(0-3歳)${children0to3}名` : "")
    : "";

  const { name, email, phone, planId, preferredDate, hotel, guests, spots, notes } =
    body;

  // Hotel is required because it is where the guide drives on the day. Guests
  // who have not booked accommodation yet are told to write 未定 rather than
  // being blocked — a blank field cannot be told apart from "we never asked".
  if (!name || !email || !phone || !preferredDate || !guests || !hotel?.trim()) {
    return Response.json(
      { error: "必須項目（お名前・連絡先・希望日・ご宿泊先・人数）をご入力ください。" },
      { status: 400 },
    );
  }

  // Length / format guards (mirrors the client maxLength attributes).
  const invalid = validateBooking(body);
  if (invalid) {
    return Response.json({ error: invalid }, { status: 400 });
  }

  // --- Gate 0: a new request must say which kind it is ------------------
  //
  // The database allows request_type to be NULL, but only because the four
  // bookings taken before the pivot have no answer to give. A request arriving
  // today always has one, so a missing value here means the form did not send
  // it — a bug, not an old row.
  //
  // Letting it through would fail OPEN. Everything downstream reads a missing
  // type as "tour" (requestTypeOf), and a tour costs the guest nothing, so a
  // restaurant booking whose type went missing would skip the $10 entirely and
  // slip past the authorisation check below. Refusing costs one error message;
  // accepting silently gives the arrangement away.
  const requestType = isRequestType(body.requestType) ? body.requestType : null;
  if (requestType === null) {
    return Response.json(
      { error: "ご依頼の種類を選択してください。" },
      { status: 400 },
    );
  }

  // --- Gate 0b: a restaurant request must be arrangeable -----------------
  //
  // Two questions whose answers we cannot get later without stopping the work
  // and emailing the guest — and that pause is the one that outlives a PayPal
  // hold (design §6-4). Asking now costs a form field; asking later costs the
  // hold, and the guest a trip through /repay.
  //
  // WHICH RESTAURANT: we are about to hold $10 for the act of getting a table.
  // Not knowing where means we cannot start, and refunding is worse for
  // everyone than refusing before any money moves.
  //
  // WHAT IF IT IS FULL: the terms allow exactly one alternative proposal, and
  // whether the guest wants one at all changes what we do the moment we find
  // out. A missing answer is not a neutral default either way — "cancel" gives
  // up a booking they might have wanted, "suggest" spends their money on a
  // restaurant they did not choose.
  const partnerName = body.partnerName?.trim() ?? "";
  const fallbackChoice =
    body.fallbackChoice === "cancel" || body.fallbackChoice === "suggest"
      ? body.fallbackChoice
      : null;

  if (requestType === "restaurant") {
    if (!partnerName) {
      return Response.json(
        { error: "ご希望のお店（第1希望）をご入力ください。" },
        { status: 400 },
      );
    }
    if (fallbackChoice === null) {
      return Response.json(
        { error: "満席だった場合のご希望をお選びください。" },
        { status: 400 },
      );
    }
  }
  // --- Gate 0c: an arrange request must say what to ask about, and the guest
  // must have accepted the one term that differs from everything else here.
  //
  // WHAT TO ASK: $25 buys enquiries on the guest's behalf. With nothing named
  // there is nothing to enquire about, and finding out costs an email to the
  // guest while their hold runs down — refuse before any money moves.
  //
  // THE TERM: the restaurant fee is not charged when we fail; this one is
  // (owner decision 2026-09-18). The form makes the guest tick it, and the
  // server checks the tick arrived, because a request posted without the form
  // would otherwise hold $25 from someone who never saw that sentence.
  if (requestType === "arrange") {
    if (!partnerName) {
      return Response.json(
        { error: "お問い合わせしたいツアー・会社名（または探してほしい内容）をご入力ください。" },
        { status: 400 },
      );
    }
    if (body.arrangeAccepted !== true) {
      return Response.json(
        { error: "お問い合わせ代行のお約束（予約の成立は保証されないこと等）をご確認のうえ、チェックを入れてください。" },
        { status: 400 },
      );
    }
  }

  // 🔴 Not required on a tour, and that asymmetry is deliberate. Arranging a
  // partner activity moves no money, so an incomplete request costs one email
  // to ask what they meant — while refusing it turns away a free enquiry on the
  // strength of a form field. The gates get strict exactly where money does.

  const plan = PLANS.find((p) => p.id === planId);
  // The charter plans go away on 2026-10-01, so most requests from then on
  // carry no plan at all. Naming the row by what it IS beats「（未選択）」,
  // which is what the Admin list and every email would otherwise display.
  const planName = plan
    ? plan.name
    : requestType === "tour"
      ? "ツアー手配"
      : REQUEST_TYPE_LABEL[requestType];

  // --- PayPal path: verify + authorize before saving --------------------
  let paymentFields: {
    payment?: "authorized";
    amount?: number;
    paypalOrderId?: string;
    paypalAuthorizationId?: string;
  } = {};
  let authorizedAmount: number | null = null;

  // Every way out below that leaves a guest without a hold also tells the owner
  // (2026-12-26). `reported` goes back to the browser so it does not repeat it.
  const alert = (
    reason: string,
    money: MoneyState,
    stage = "カードのお預かり（仮押さえ）",
    authorizationId?: string,
  ) =>
    reportPaymentFailure({
      stage,
      reason,
      money,
      guest: { ...body, requestType, partnerName },
      ip: clientIp(request),
      orderId: body.paypalOrderId,
      authorizationId,
      userAgent: request.headers.get("user-agent"),
    });

  if (body.paypalOrderId && isPaypalConfigured()) {
    // Must be the SAME function the create-order route used. If the two ever
    // disagree, the equality check below rejects every order the browser just
    // approved — the guest sees a failure on a card that was fine.
    const calc = amountForRequest(
      requestType, // validated by gate 0, not the raw body value
      planId,
      Number(guests),
      preferredDate,
    );
    if (!calc) {
      return Response.json(
        { error: "この内容ではお支払いは発生しません。" },
        { status: 400 },
      );
    }
    // Until PayPal is asked for the hold, a failure cannot have placed one.
    let askedForHold = false;
    try {
      // Verify the approved order's amount matches our server-computed price,
      // so a tampered order can't be authorized at the wrong amount.
      const order = (await getOrder(body.paypalOrderId)) as PaypalOrder & {
        purchase_units?: { amount?: { value?: string } }[];
      };
      const orderValue = Number(order.purchase_units?.[0]?.amount?.value ?? "0");
      if (orderValue.toFixed(2) !== calc.amount.toFixed(2)) {
        const reported = await alert(
          `PayPal の注文金額（$${orderValue.toFixed(2)}）が当社の計算（$${calc.amount.toFixed(2)}）と一致しません`,
          "none",
        );
        return Response.json(
          { error: "金額が一致しません。もう一度お試しください。", reported },
          { status: 400 },
        );
      }
      askedForHold = true;
      const { authorizationId, status } = await authorizeOrder(body.paypalOrderId);
      // Only a CREATED authorization is a real hold. PayPal can return DENIED
      // (card/risk declined — including self-payments) or other non-hold states;
      // in that case do NOT save a "held" booking or tell the customer it's held.
      if (status !== "CREATED") {
        // PENDING is PayPal still deciding: it can turn into a real hold later,
        // with no booking behind it.
        const reported = await alert(
          status === "PENDING"
            ? "PayPal がお支払いを審査中です（PENDING）。依頼は受け付けていません"
            : `カードの承認が下りませんでした（${status}）`,
          status === "PENDING" ? "unknown" : "none",
          undefined,
          authorizationId,
        );
        return Response.json(
          {
            reported,
            error:
              "カードの承認が完了しませんでした。別のカードでお試しいただくか、カード発行会社へご確認ください。",
          },
          { status: 402 },
        );
      }
      paymentFields = {
        payment: "authorized",
        // Snapshot the price actually held on the card. Later confirmation
        // emails and refunds read this instead of recomputing, so a future
        // price change can't restate what this customer was charged.
        amount: calc.amount,
        paypalOrderId: body.paypalOrderId,
        paypalAuthorizationId: authorizationId,
      };
      authorizedAmount = calc.amount;
    } catch (err) {
      console.error("PayPal authorize failed:", err);
      const reported = await alert(
        describePaypalError(err),
        askedForHold ? moneyAfterAuthorizeError(err) : "none",
      );
      return Response.json(
        { error: "決済の確定に失敗しました。時間をおいて再度お試しください。", reported },
        { status: 502 },
      );
    }
  }

  // --- Gate 1: a restaurant request without a hold is not a request -----
  //
  // Everything above only runs when the browser sent an approved order id. If
  // it did not — the field was missing, the client skipped the PayPal step, the
  // request was posted directly — execution simply falls through to here with
  // no authorisation, and this used to save the booking and answer
  // {"ok":true,"authorized":false}. That is not theoretical: it was reproduced
  // against production on 2026-09-11 on the first try.
  //
  // A tour could survive that, because a tour was always going to be charged
  // later or not at all. The $10 cannot: there is no later. Once the request is
  // saved we go and get the table, and the only moment we could have taken the
  // fee has passed. So the failure has to happen here, before anything is
  // stored and before any work is promised.
  // Arrange (2026-10-19) is held the same way and fails the same way: the $25
  // is captured from this hold when the first report goes out, and there is no
  // other moment to take it.
  if (isPaidRequest(requestType) && !paymentFields.paypalAuthorizationId) {
    if (!isPaypalConfigured()) {
      // Not the guest's fault — say so, and do not imply their card failed.
      const reported = await alert(
        "🔴 サイトの PayPal 設定（鍵）が入っていません。すべてのお客様が支払えない状態です",
        "none",
      );
      return Response.json(
        {
          reported,
          error: `ただいま${REQUEST_TYPE_LABEL[requestType]}を受け付けられません。お手数ですが ${CONTACT_EMAIL} までご連絡ください。`,
        },
        { status: 503 },
      );
    }
    // Our own form cannot get here unless the browser half of the PayPal
    // settings is missing — it then skips the payment step altogether.
    const reported = await alert(
      "お支払いの情報が付いていない依頼が届きました（決済欄が表示されていない可能性があります）",
      "none",
    );
    return Response.json(
      { error: "お支払い情報を確認できませんでした。お手数ですが、もう一度お試しください。", reported },
      { status: 402 },
    );
  }

  let saved;
  try {
    saved = await addBooking({
      name,
      email,
      phone,
      requestType,
      partnerName,
      fallbackChoice,
      budgetHint: body.budgetHint?.trim() ?? "",
      cuisineHint: body.cuisineHint?.trim() ?? "",
      planId: planId ?? "",
      planName,
      preferredDate,
      hotel: hotel.trim(),
      guests: Number(guests),
      // Stored from 2026-10-01 (it used to reach only the owner's email). A
      // request without the split stays null rather than being read as "all
      // adults" — see guestBreakdownLabel().
      adults: hasBreakdown ? adults : null,
      children4to11: hasBreakdown ? children4to11 : null,
      children0to3: hasBreakdown ? children0to3 : null,
      spots: spots?.trim() ?? "",
      notes: notes?.trim() ?? "",
      ...paymentFields,
    });
  } catch (err) {
    console.error("Failed to save booking:", err);
    // Compensating action: if we already placed a hold on the card above but
    // couldn't save the booking, release the hold so the customer isn't left
    // with an orphaned authorization (money held with no booking on record).
    let reported = false;
    if (paymentFields.paypalAuthorizationId) {
      let released = false;
      try {
        await voidAuthorization(paymentFields.paypalAuthorizationId);
        released = true;
        console.error(
          "Voided orphaned authorization after save failure:",
          paymentFields.paypalAuthorizationId,
        );
      } catch (voidErr) {
        // Best-effort. If this also fails, the hold expires on its own; log so
        // it can be reconciled manually.
        console.error("Failed to void orphaned authorization:", voidErr);
      }
      reported = await alert(
        "カードのお預かりはできましたが、依頼を保存できませんでした（データベースの障害の可能性）",
        released ? "released" : "stuck",
        "依頼の保存",
        paymentFields.paypalAuthorizationId,
      );
    }
    return Response.json(
      { error: "送信できませんでした。時間をおいて再度お試しください。", reported },
      { status: 503 },
    );
  }

  const authorized = authorizedAmount != null;
  const amountStr = authorizedAmount != null ? authorizedAmount.toFixed(2) : "";

  // --- Business notification (to tour@ / owner) -------------------------
  const bizSubject = `【リクエスト予約】${name} 様／${planName}`;
  const bizText = [
    `新しいリクエスト予約が入りました。`,
    ``,
    `お名前:   ${name}`,
    `連絡先:   ${email} / ${phone}`,
    `種類:     ${requestType === "tour" ? "ツアー手配" : REQUEST_TYPE_LABEL[requestType]}`,
    // Only when an actual charter plan was chosen. Without the guard this
    // repeats the line above word for word on every post-pivot request, since
    // planName falls back to the name of the request type.
    ...(plan ? [`プラン:   ${planName}`] : []),
    ...(partnerName
      ? [
          `${
            requestType === "restaurant"
              ? "第1希望の店"
              : requestType === "arrange"
                ? "問い合わせ先・ツアー（提携外）"
                : "提携先・ツアー"
          }: ${partnerName}`,
        ]
      : []),
    // 🔴 The owner acts on this the moment the restaurant says no, so it has to
    // be in the mail that arrives with the request — not only in the Admin
    // screen they may not have open.
    ...(requestType === "restaurant"
      ? [
          `満席の場合: ${
            fallbackChoice === "suggest"
              ? "別のお店を提案してほしい（提案は1件まで）"
              : "キャンセル（料金は請求しない）"
          }`,
          ...(body.budgetHint?.trim()
            ? [`ご予算の目安: ${body.budgetHint.trim()}`]
            : []),
          ...(body.cuisineHint?.trim()
            ? [`お料理の種類: ${body.cuisineHint.trim()}`]
            : []),
        ]
      : []),
    `希望日時: ${preferredDate}`,
    `ご宿泊先: ${hotel.trim()}`,
    `人数:     ${guests}名${guestBreakdown ? `（${guestBreakdown}）` : ""}`,
    // The wishlist field belonged to the charter, where the guest chose where
    // the car went. The form stopped asking at stage 4; the column stays for
    // the bookings that did answer, so print it only when there is an answer.
    ...(spots?.trim() ? [``, `行きたいスポット:`, spots.trim()] : []),
    ``,
    `その他ご要望:`,
    notes?.trim() || "（なし）",
    ``,
    authorized
      ? requestType === "arrange"
        ? `お支払い: PayPalで ${amountStr} を仮押さえ済み（1回目の報告を送ったら管理画面の「1回目の報告を送った」で確定／お断り時に自動解除）`
        : `お支払い: PayPalで ${amountStr} を仮押さえ済み（確定時に自動決済／お断り時に自動解除）`
      : `お支払い: 未設定（リクエストのみ）`,
    // 🔴 The owner's working rules for this kind, in the mail that starts the
    // work, so they are in front of whoever picks it up.
    ...(requestType === "arrange"
      ? [
          ``,
          `▼ 提携外ツアー代行の進め方`,
          `・実施会社へは英語で、tour@ の Gmail から問い合わせる（送信履歴が「回数」の根拠）`,
          `・最大${ARRANGE_MAX_EXCHANGES}回＝問い合わせ→返事→お客様へ報告 で1回。返事が来ない分・お客様とのメールは数えない`,
          `・1回目の報告に必ず入れる：ツアー代金と支払い方法（現地払いか事前カードか）／実施会社のキャンセル規定`,
          `・提携先で叶う内容なら、まず提携先をご提案（提携先の手配は無料）`,
          `・1回目の報告を送ったら、管理画面で「1回目の報告を送った」を押す＝${amountStr} 確定`,
        ]
      : []),
    `受付番号: ${refLabel(saved)}`,
    `— Mokaru Guam サイトのリクエストフォームより`,
  ].join("\n");

  // --- Customer acknowledgement (design §8, mail #1) --------------------
  //
  // 🔴 This is sent to EVERY request, immediately. Three things it used to say
  // were wrong from 2026-10-01, and each was a written promise:
  //
  //   「ガイド・車両の空き状況をご連絡します」— we own neither any more. What
  //   we check is whether the shop or the partner has room.
  //
  //   「実施日の8日以上前=全額返金…」— that is the TOUR ladder. A restaurant
  //   guest was handed a written promise of a full refund 8 days out, which
  //   contradicts the terms, the cancel route and lib/refund-policy.ts all at
  //   once. The audit found the same defect on two screens; this is the copy
  //   of it that arrives by email and cannot be corrected afterwards.
  //
  //   「LINE でお気軽に」— the pivot runs on email only.
  //
  // 🔴 「48時間以内に状況を」is deliberate: a STATUS, not a result. The shop
  // answers on its own schedule and we must not promise theirs.
  const cancel = cancelUrl(saved.id, SITE_URL);
  const isRestaurant = requestType === "restaurant";
  const isArrange = requestType === "arrange";
  const custSubject = isPaidRequest(requestType)
    ? `【Mokaru Guam】ご依頼を受け付けました（まだ請求されていません）`
    : `【Mokaru Guam】ご依頼を受け付けました`;

  // 🔴 Arrange is the one kind that is charged when it fails. Step 2 and 3
  // say so in plain words, because the guest's other two experiences of this
  // site (restaurant, partner tour) both taught them the opposite.
  const flow = isArrange
    ? [
        `1. これから実施会社へ英語でお問い合わせします。48時間以内に状況をご連絡します。`,
        `2. 1回目のご報告をお送りした時点で、代行料 ${amountStr} のお支払いが確定します。それより前に取りやめる場合は、料金はいただきません。`,
        `3. 代行料は、実施会社とのやりとり最大${ARRANGE_MAX_EXCHANGES}回分の料金です。ご予約が取れなかった場合も、ご返金はいたしかねます。`,
        `4. ツアー代金は代行料とは別です。お支払い方法と実施会社のキャンセル規定は、1回目のご報告で必ずお知らせします。`,
        `5. 事前のカード決済が必要なツアーは、当社はカード情報をお預かりしないため、確認結果のご報告までとなります（ご予約はお客様ご自身でお願いします）。`,
      ]
    : isRestaurant
    ? [
        `1. これからお店にお席の空きを確認します。48時間以内に状況をご連絡します。`,
        `2. お席が取れた時点で手配料 $${amountStr} のお支払いが確定します。`,
        `3. お取りできなかった場合、料金はいただきません（カードのお預かりを解除します）。`,
        `4. お食事代はお店で直接お支払いください。`,
      ]
    : [
        `1. これから実施会社に空き状況を確認します。48時間以内に状況をご連絡します。`,
        `2. 当社へのお支払いはありません。ツアー代金は当日、実施会社へお支払いください。`,
        `3. お手配できなかった場合も、料金は一切発生しません。`,
      ];

  // The cancellation line differs by what was bought, for the same reason the
  // cancel page and the Admin buttons now differ: the arrangement fee buys the
  // act of getting the table, and that work cannot be resold once it is done.
  const cancelLines = isArrange
    ? [
        `▼ キャンセルについて`,
        `下記リンクからキャンセルいただけます：`,
        cancel,
        `1回目のご報告をお送りする前のキャンセルは、料金はいただきません（カードのお預かりを解除します）。1回目のご報告のあとは、代行料のご返金はいたしかねます。ツアーそのもののキャンセルは、実施会社の規定に従います。`,
      ]
    : isRestaurant
    ? [
        `▼ キャンセルについて`,
        `下記リンクからキャンセルいただけます：`,
        cancel,
        `お席のお手配が完了したあとのキャンセルは、手配料のご返金はいたしかねます。お店へのご連絡は当社が代行しますので、お客様からご連絡いただく必要はありません。`,
      ]
    : [
        `▼ キャンセルについて`,
        `下記リンクからキャンセルいただけます：`,
        cancel,
        `当社へのお支払いがないため、キャンセル料も発生しません。実施会社の規定がある場合は、お手配の際にご案内します。`,
      ];

  const custText = [
    `${name} 様`,
    ``,
    `この度はご依頼をありがとうございます。内容を受け付けました。`,
    authorized
      ? `現時点では${isArrange ? "代行料" : "手配料"}のお預かり（仮押さえ）のみで、まだ請求されていません。`
      : `この時点では料金は発生していません。`,
    ``,
    `▼ ご依頼の内容`,
    `種類:     ${isArrange ? "ツアーのお問い合わせ・予約代行（提携外）" : isRestaurant ? "レストランの予約代行" : "アクティビティ・ツアーの手配"}`,
    ...(partnerName
      ? [`${isRestaurant ? "お店:     " : isArrange ? "お問い合わせ先: " : "お手配先: "}${partnerName}`]
      : []),
    `ご希望日時: ${preferredDate}`,
    `ご滞在先: ${hotel.trim()}`,
    `人数:     ${guests}名${guestBreakdown ? `（${guestBreakdown}）` : ""}`,
    ...(authorized
      ? [`${isArrange ? "代行料" : "手配料"}:   ${amountStr}（お預かり中・未請求）`]
      : []),
    ``,
    `▼ このあとの流れ`,
    ...flow,
    ``,
    ...cancelLines,
    ``,
    `ご不明な点は ${CONTACT_EMAIL} までご返信ください。`,
    `受付番号: ${refLabel(saved)}`,
    `— Mokaru Guam`,
  ].join("\n");

  // 🔴 Through sendMail(), which reads Resend's `{ error }`. This route used to
  // call Resend directly inside a try/catch — but Resend never throws, so a
  // failed send of either mail was reported as delivered (2026-10-15 audit).
  // The request is saved by now, so neither failure fails the request; each is
  // reported separately because they matter to different people:
  //   • the owner notice failing means nobody knows to start — the
  //     pending-requests cron is the backstop for that;
  //   • the guest copy failing means the guest's screen must not claim that an
  //     email was sent, and has to give them the reference number instead.
  const owner = await sendMail({
    to: CONTACT_EMAIL,
    replyTo: email,
    subject: bizSubject,
    text: bizText,
    bccOwner: true,
  });
  const guest = await sendMail({
    to: email,
    subject: custSubject,
    text: custText,
  });
  if (!owner.delivered || !guest.delivered) {
    console.error("[booking] saved, but a notification was not delivered", {
      ref: refLabel(saved),
      ownerNotified: owner.delivered,
      guestNotified: guest.delivered,
    });
  }

  return Response.json({
    ok: true,
    // `delivered` is the GUEST's confirmation — it is what the success screen
    // tells them they received.
    delivered: guest.delivered,
    ownerNotified: owner.delivered,
    ref: refLabel(saved),
    authorized,
    amount: authorizedAmount,
    planId: planId ?? "",
  });
}
