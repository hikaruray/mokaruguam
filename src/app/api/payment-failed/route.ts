import { reportPaymentFailure, type MoneyState } from "@/lib/payment-alert";
import { verifyRepayToken } from "@/lib/cancel-token";
import { getBooking, refLabel, requestTypeOf } from "@/lib/store";
import { rateLimit, clientIp } from "@/lib/spam";

// The browser's half of lib/payment-alert.ts: failures the server cannot see.
//
// Public by necessity, so it is built to be worthless to abuse: it writes
// nothing, mails only the owner, takes the stage from a fixed list rather than
// as text, and always gives the same answer.
const STAGES: Record<
  string,
  { stage: string; reason: string; money: MoneyState; cancelled?: boolean }
> = {
  load: {
    stage: "決済ボタンの表示",
    reason:
      "PayPal の決済ボタンを読み込めませんでした（お客様の通信・広告ブロック、または PayPal 側の障害）",
    money: "none",
  },
  paypal: {
    stage: "PayPal の画面",
    reason: "PayPal の手続き中にエラーが出ました",
    money: "none",
  },
  cancel: {
    stage: "PayPal の画面",
    reason:
      "お客様が途中で画面を閉じました。カードが断られた場合も、途中でやめた場合もこの表示になります（こちらからは区別できません）",
    money: "none",
    cancelled: true,
  },
  submit: {
    stage: "お支払い承認後の送信",
    reason: "お客様は PayPal で承認しましたが、依頼の受付を確認できませんでした",
    money: "unknown",
  },
};

export async function POST(request: Request) {
  const done = () => Response.json({ ok: true });
  const ip = clientIp(request);
  if (!rateLimit(`payment-failed:${ip}`)) return done();

  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await request.json();
    if (!parsed || typeof parsed !== "object") return done();
    body = parsed as Record<string, unknown>;
  } catch {
    return done();
  }

  const kind =
    typeof body.stage === "string" && Object.hasOwn(STAGES, body.stage)
      ? STAGES[body.stage]
      : null;
  if (!kind) return done();

  // From /repay the browser holds only its signed link; who it belongs to is
  // looked up here instead of being taken from the page.
  let guest: Record<string, unknown> = body;
  let ref: string | undefined;
  if (typeof body.token === "string") {
    const id = verifyRepayToken(body.token);
    if (!id) return done();
    try {
      const b = await getBooking(id);
      if (!b) return done();
      guest = { ...b, requestType: requestTypeOf(b) };
      ref = refLabel(b);
    } catch (err) {
      // Still worth saying that somebody could not pay.
      console.error("payment-failed: could not read the booking:", err);
      guest = {};
      ref = id;
    }
  }

  const detail = typeof body.detail === "string" ? body.detail.trim().slice(0, 300) : "";
  await reportPaymentFailure({
    ...kind,
    reason: detail ? `${kind.reason}／画面の記録: ${detail}` : kind.reason,
    guest,
    ref,
    ip,
    fromBrowser: true,
    orderId: typeof body.orderId === "string" ? body.orderId : null,
    userAgent: request.headers.get("user-agent"),
  });
  return done();
}
