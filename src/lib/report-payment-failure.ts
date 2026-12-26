// Browser side of the payment alert: tells /api/payment-failed what went wrong.
//
// Fire and forget. It must never throw, delay, or change what the guest sees —
// keepalive lets it finish even if they close the tab straight after.
export type FailureStage = "load" | "paypal" | "cancel" | "submit";

export function sendPaymentFailure(
  stage: FailureStage,
  info: Record<string, unknown>,
  detail?: unknown,
  orderId?: string,
): void {
  try {
    const message =
      detail instanceof Error ? detail.message : detail == null ? "" : String(detail);
    void fetch("/api/payment-failed", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...info, stage, detail: message.slice(0, 300), orderId }),
      keepalive: true,
    }).catch(() => {});
  } catch {
    // Reporting a failure must not become one.
  }
}
