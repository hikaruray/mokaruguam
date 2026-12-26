"use client";

import { useCallback, useRef, useState } from "react";
import PaypalCheckout from "@/components/PaypalCheckout";
import { PAYPAL_ENABLED } from "@/lib/config";
import { sendPaymentFailure, type FailureStage } from "@/lib/report-payment-failure";

type State = "idle" | "saving" | "done" | "error";

// The payment half of /repay. Deliberately the same two-step shape as the
// booking form: the server creates the AUTHORIZE order (so the amount is never
// the browser's to choose), PayPal collects the card, and the approved order id
// comes back here to be turned into a hold on the server.
export default function RepayForm({
  token,
  amount,
  isArrange = false,
}: {
  token: string;
  amount: number;
  // Arrange (2026-10-19): captured at the first report, not when a table is held.
  isArrange?: boolean;
}) {
  const feeLabel = isArrange ? "代行料" : "手配料";
  const [state, setState] = useState<State>("idle");
  const [error, setError] = useState("");
  // Same meaning as in BookingForm: the server already told the owner.
  const alerted = useRef(false);

  const reportFailure = useCallback(
    (stage: FailureStage, detail?: unknown, orderId?: string) => {
      if (stage === "paypal" && alerted.current) return;
      sendPaymentFailure(stage, { token }, detail, orderId);
    },
    [token],
  );

  const createOrder = useCallback(async (): Promise<string> => {
    alerted.current = false;
    const res = await fetch("/api/booking/repay/create-order", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    });
    const data = await res.json();
    if (!res.ok || !data.id) {
      alerted.current = Boolean(data.reported);
      throw new Error(data.error || "order failed");
    }
    return data.id as string;
  }, [token]);

  const onApproved = useCallback(
    async (paypalOrderId: string) => {
      setState("saving");
      setError("");
      try {
        const res = await fetch("/api/booking/repay", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token, paypalOrderId }),
        });
        const data = await res.json();
        if (!res.ok) {
          // 🔴 The hold may well exist at this point even though saving it
          // failed, so never invite an immediate retry: that is how one table
          // ends up with two holds. The server releases what it could not
          // record; the guest is told to wait and, if in doubt, to ask us.
          setError(
            data.error ||
              "お手続きを完了できませんでした。時間をおいて再度お試しください。",
          );
          setState("error");
          if (!data.reported) reportFailure("submit", data.error, paypalOrderId);
          return;
        }
        setState("done");
      } catch (err) {
        setError("通信エラーが発生しました。時間をおいて再度お試しください。");
        setState("error");
        reportFailure("submit", err, paypalOrderId);
      }
    },
    [token, reportFailure],
  );

  if (state === "done") {
    return (
      <div className="mt-6 rounded-2xl border border-emerald-200 bg-emerald-50 p-6 text-sm">
        <div className="text-lg font-bold text-emerald-700">
          お手続きを承りました
        </div>
        <p className="mt-2 text-emerald-800">
          {feeLabel} ${amount.toFixed(2)} をお預かり（仮押さえ）しました。まだ請求されていません。
        </p>
        <p className="mt-2 text-emerald-800">
          {isArrange
            ? "これから実施会社へお問い合わせします。結果はメールでご報告します。1回目のご報告をお送りした時点でお支払いが確定します。"
            : "これからお店へお席の確保をご依頼します。結果はメールでご連絡します。お席をご用意できなかった場合は仮押さえを解除し、料金は発生しません。"}
        </p>
      </div>
    );
  }

  if (!PAYPAL_ENABLED) {
    // Our configuration, not their card — say which, and do not leave them
    // pressing a button that cannot work.
    return (
      <div className="mt-6 rounded-2xl border border-line bg-white p-5 text-sm text-muted">
        ただいまオンラインでのお手続きを受け付けられません。お手数ですがメールでご連絡ください。
      </div>
    );
  }

  return (
    <div className="mt-6 rounded-2xl border border-line bg-white p-5">
      <p className="text-sm font-bold text-ink">
        {feeLabel} ${amount.toFixed(2)} のお支払い手続き
      </p>
      <div className="mt-4">
        <PaypalCheckout
          createOrder={createOrder}
          onApproved={onApproved}
          onError={(message) => {
            setError(message);
            setState("error");
          }}
          onFailure={reportFailure}
        />
      </div>
      {state === "saving" && (
        <p className="mt-3 text-center text-sm text-muted">処理中…</p>
      )}
      {state === "error" && (
        <p className="mt-3 text-sm font-medium text-rose-600">{error}</p>
      )}
    </div>
  );
}
