import { dashboardOrigin } from "./config.ts";
import { ServerConfigError } from "./server-config-error.ts";

export const DEFAULT_ARMADA_MAIL_FROM = "Armada <notifications@armada.thevibecompany.co>";
export type ResendMailConfig = { apiKey: string; from: string; dashboardUrl: string };
export type CreditBorrowEmailInput = {
  to: string;
  borrowerEmail: string;
  accountName: string;
  harnessLabel: string;
  requestedPercent: number;
  windowLabel: string;
  note?: string | null;
  reviewUrl: string;
};

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (v: string) => v.replace(/[&<>"']/g, (c) => ESC[c]!);
const line = (v: string) => v.replace(/[\r\n]+/g, " ").trim();

export function resendMailFromEnv(env: Record<string, string | undefined>) {
  const apiKey = env.RESEND_API_KEY?.trim();
  if (!apiKey) return undefined;
  const from = env.ARMADA_MAIL_FROM?.trim() || DEFAULT_ARMADA_MAIL_FROM;
  if (/[\r\n]/.test(from)) throw new ServerConfigError("ARMADA_MAIL_FROM must not contain newlines.");
  const dashboardUrl = dashboardOrigin(env.ARMADA_DASHBOARD_URL?.trim() || undefined, env.NODE_ENV === "development");
  return { apiKey, from, dashboardUrl } satisfies ResendMailConfig;
}

export async function sendCreditBorrowEmail(
  input: CreditBorrowEmailInput,
  config?: ResendMailConfig | null,
  fetchImpl: typeof fetch = fetch,
) {
  if (!config?.apiKey?.trim()) return "not_configured" as const;
  const [to, url] = [line(input.to), /^https?:\/\//i.test(input.reviewUrl) ? input.reviewUrl : ""];
  if (!to || !url) return "failed" as const;
  const pct = `${Math.round(input.requestedPercent * 100) / 100}%`;
  const [who, acc] = [line(input.borrowerEmail) || "A teammate", line(input.accountName) || "your subscription"];
  const [h, win, note] = [
    line(input.harnessLabel) || "Armada",
    line(input.windowLabel) || "quota",
    input.note?.trim() || null,
  ];
  const subject = `${who} asked to borrow ${pct} of your ${h} credits`;
  const text = `${who} asked to borrow ${pct} (${win}) from your ${h} account "${acc}".${note ? `\n\nNote: ${note}` : ""}\n\nReview: ${url}`;
  const noteHtml = note
    ? `<p style="margin:12px 0;padding:10px 12px;background:#f4f4f5;border-radius:6px;">${esc(note)}</p>`
    : "";
  const html = `<div style="font-family:sans-serif;line-height:1.5;color:#111;"><p><strong>${esc(who)}</strong> asked to borrow <strong>${esc(pct)}</strong> (${esc(win)}) from your ${esc(h)} account <strong>${esc(acc)}</strong>.</p>${noteHtml}<p><a href="${esc(url)}" style="display:inline-block;padding:8px 14px;background:#111;color:#fff;text-decoration:none;border-radius:6px;">Review request</a></p><p style="font-size:12px;color:#555;">Or open: ${esc(url)}</p></div>`;
  try {
    const body = JSON.stringify({ from: config.from, to: [to], subject, html, text });
    const headers = { Authorization: `Bearer ${config.apiKey}`, "Content-Type": "application/json" };
    const init = { method: "POST", headers, body, redirect: "error" as const, signal: AbortSignal.timeout(5_000) };
    const res = await fetchImpl("https://api.resend.com/emails", init);
    return (res.ok ? "sent" : "failed") as "sent" | "failed" | "not_configured";
  } catch {
    return "failed" as const;
  }
}
