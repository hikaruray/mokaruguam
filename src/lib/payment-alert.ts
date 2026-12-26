// Tells the owner when a guest tried to pay and it did not go through.
//
// Why this exists (2026-12-26): a guest wrote to say the payment system was
// unavailable, and we had nothing — no mail, no row, no screen. Every failure
// before a booking is saved ended in console.error, which nobody reads and
// Vercel does not keep. The guest had to be the monitoring.
//
// Two reporters feed this:
//   • the server routes, which know PayPal's actual answer;
//   • the browser, via /api/payment-failed, for what the server never sees —
//     the PayPal script blocked, an error or a declined card inside PayPal's
//     own window, a response that never arrived.
// A route that has already alerted answers `reported: true` so the browser does
// not send the same failure twice.
//
// 🔴 The mail must never overstate what is known about the money. "Nothing was
// held" is only written where PayPal said so or was never asked; a timeout
// after asking is "check PayPal", because the hold may exist.

import "server-only";
import { sendMail } from "./email";
import { CONTACT_EMAIL } from "./config";
import { PaypalApiError } from "./paypal";
import { REQUEST_TYPE_LABEL, isRequestType } from "./request-types";

// What is true about the guest's money at the moment of failure.
export type MoneyState = "none" | "released" | "unknown" | "stuck";

const MONEY_LINE: Record<MoneyState, string> = {
  none: "請求もカードのお預かりも発生していません。",
  released: "いったんお預かりしましたが、自動で解除しました。請求はありません。",
  unknown:
    "🔴 カードのお預かりが成立している可能性があります。PayPal の取引履歴を確認してください。",
  stuck:
    "🔴 カードのお預かりが残っています（自動の解除に失敗）。PayPal で下の取引番号を無効にしてください。",
};

export interface AlertGuest {
  name?: unknown;
  email?: unknown;
  phone?: unknown;
  requestType?: unknown;
  partnerName?: unknown;
  preferredDate?: unknown;
  guests?: unknown;
}

export interface PaymentFailure {
  // Where it stopped, in the owner's words. Also the de-duplication key.
  stage: string;
  // What happened, in the owner's words.
  reason: string;
  money: MoneyState;
  guest?: AlertGuest;
  // Identifies the visitor when there is no email address to go by.
  ip: string;
  orderId?: string | null;
  authorizationId?: string | null;
  // The booking this belongs to, when there already is one (/repay).
  ref?: string;
  userAgent?: string | null;
  // The guest closed PayPal's window. It may be a declined card or a change of
  // mind, and we cannot tell which — so it is not headed as a failure.
  cancelled?: boolean;
  // Came in through the public endpoint. Such a report never escapes the hourly
  // cap, or anyone could spend the day's mail by posting to it.
  fromBrowser?: boolean;
}

// PayPal's codes, for the ones the owner can act on.
const ISSUE_JA: Record<string, string> = {
  INSTRUMENT_DECLINED: "カード会社または PayPal がカードを断りました",
  TRANSACTION_REFUSED: "PayPal が取引を断りました",
  PAYER_ACTION_REQUIRED: "お客様側での追加の確認（本人認証など）が必要です",
  ORDER_NOT_APPROVED: "お客様の承認が完了していません",
  ORDER_ALREADY_AUTHORIZED: "この注文はすでにお預かり済みです",
  PAYEE_ACCOUNT_RESTRICTED: "🔴 当社の PayPal アカウントに制限がかかっています",
  PAYEE_ACCOUNT_LOCKED_OR_CLOSED: "🔴 当社の PayPal アカウントがロックまたは閉鎖されています",
  PAYEE_ACCOUNT_INVALID: "🔴 当社の PayPal アカウントの設定に問題があります",
  PERMISSION_DENIED: "🔴 当社の PayPal アカウントに必要な権限がありません",
};

/** PayPal's answer as one readable line, always with the raw code beside it. */
export function describePaypalError(err: unknown): string {
  if (err instanceof PaypalApiError) {
    const known = err.issues.map((i) => ISSUE_JA[i]).find(Boolean);
    const codes = err.issues.join(", ") || "コードなし";
    return `${known ?? "PayPal がエラーを返しました"}（HTTP ${err.status}・${codes}）`;
  }
  const message = err instanceof Error ? err.message : String(err);
  const token = message.match(/PayPal token error (\d+)/);
  if (token) {
    return `🔴 PayPal への接続に失敗しました。鍵（Client ID / Secret）の設定か、PayPal 側の障害が考えられます（HTTP ${token[1]}）`;
  }
  return `PayPal から応答がありませんでした（${message.slice(0, 200)}）`;
}

/**
 * Whether a failed authorize call could still have placed a hold. PayPal
 * answering 4xx means it refused; a timeout, a dropped connection or a 5xx
 * means it may have acted and we did not hear.
 */
export function moneyAfterAuthorizeError(err: unknown): MoneyState {
  if (!(err instanceof PaypalApiError) || err.status >= 500) return "unknown";
  // The one refusal that means the opposite: an earlier attempt went through.
  return err.hasIssue("ORDER_ALREADY_AUTHORIZED") ? "unknown" : "none";
}

// Everything below can come from a public endpoint, so it is flattened to one
// line and capped before it reaches a subject or a body.
function line(v: unknown, max = 200): string {
  if (typeof v !== "string" && typeof v !== "number") return "";
  return String(v).replace(/\s+/g, " ").trim().slice(0, max);
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// One mail per guest per kind of failure per 10 minutes: somebody pressing the
// button four times is one problem, not four. And a ceiling per hour, because
// Resend's free tier is 100 mails a day across three businesses and a PayPal
// outage must not spend the ones that carry real bookings.
//
// Per server instance, like rateLimit() in spam.ts — a brake, not a guarantee.
const DEDUPE_MS = 10 * 60_000;
const HOURLY_CAP = 20;
const lastSent = new Map<string, number>();
let sentTimes: number[] = [];

/**
 * Mail the owner about one failure. Never throws, and returns whether the owner
 * has been told — true also when this same failure was mailed a moment ago.
 */
export async function reportPaymentFailure(f: PaymentFailure): Promise<boolean> {
  try {
    const now = Date.now();
    const g = f.guest ?? {};
    const email = line(g.email);
    const orderId = line(f.orderId, 60);
    // 🔴 A hold the server says may exist is never throttled away: each one is a
    // separate hold somebody has to look at.
    const moneyAtRisk = f.money === "unknown" || f.money === "stuck";
    const key = `${email || f.ip}|${f.stage}|${moneyAtRisk ? orderId : ""}`;

    for (const [k, t] of lastSent) if (now - t >= DEDUPE_MS) lastSent.delete(k);
    if (lastSent.has(key)) return true;
    sentTimes = sentTimes.filter((t) => now - t < 3600_000);
    if ((!moneyAtRisk || f.fromBrowser) && sentTimes.length >= HOURLY_CAP) {
      console.error("[payment-alert] hourly cap reached, not mailed:", f.stage, f.reason);
      return false;
    }

    const name = line(g.name, 100);
    const who = name ? `${name} 様` : "お客様（お名前不明）";
    const headline = moneyAtRisk
      ? "🔴【決済・要確認】"
      : f.cancelled
        ? "【決済が中断されました】"
        : "【決済エラー】";
    const text = [
      f.cancelled
        ? "お客様が PayPal の画面を閉じ、お支払いが完了していません。"
        : "お客様のお支払い手続きが完了しませんでした。",
      "",
      `どこで:   ${f.stage}`,
      `内容:     ${line(f.reason, 500)}`,
      `お金:     ${MONEY_LINE[f.money]}`,
      "",
      `お名前:   ${name || "（不明）"}`,
      `連絡先:   ${[email, line(g.phone, 60)].filter(Boolean).join(" / ") || "（不明）"}`,
      `種類:     ${isRequestType(g.requestType) ? REQUEST_TYPE_LABEL[g.requestType] : "（不明）"}`,
      `お手配先: ${line(g.partnerName) || "（不明）"}`,
      `希望日時: ${line(g.preferredDate, 100) || "（不明）"}`,
      `人数:     ${line(g.guests, 5) || "（不明）"}`,
      ...(f.ref ? [`受付番号: ${line(f.ref, 40)}`] : []),
      "",
      ...(f.ref ? [] : ["この依頼はまだ受け付けられていません（管理画面にも載っていません）。"]),
      "このあとお客様がやり直して成功した場合は、通常の予約メールが別に届きます。",
      ...(EMAIL_RE.test(email) ? ["このメールに返信すると、お客様に届きます。"] : []),
      "",
      "--- 調査用 ---",
      ...(orderId ? [`PayPal 注文番号: ${orderId}`] : []),
      ...(f.authorizationId ? [`PayPal 取引番号（お預かり）: ${line(f.authorizationId, 60)}`] : []),
      ...(f.userAgent ? [`お客様の環境: ${line(f.userAgent, 300)}`] : []),
      `発生時刻: ${new Date(now + 10 * 3600_000).toISOString().slice(0, 16).replace("T", " ")}（グアム時間）`,
    ].join("\n");

    const { delivered } = await sendMail({
      to: CONTACT_EMAIL,
      subject: `${headline}${who}`,
      text,
      replyTo: EMAIL_RE.test(email) ? email : undefined,
    });
    // Only a mail that left counts. A failed one must not silence the retry.
    if (delivered) {
      lastSent.set(key, now);
      sentTimes.push(now);
    }
    return delivered;
  } catch (err) {
    // A guest is waiting on the response this is called from.
    console.error("[payment-alert] could not report a failure:", err);
    return false;
  }
}
