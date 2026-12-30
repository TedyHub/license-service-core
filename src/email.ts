import type { Mail } from "./app";

/**
 * Mail delivery. Replace the body with whatever your other services already
 * use; the rest of the code only needs `(mail) => Promise<void>` that throws
 * on failure (a throw makes the Stripe webhook return 500, so Stripe retries
 * and the key email is not lost).
 *
 * Uses Resend's HTTP API. Missing settings are an error at startup: printing
 * keys to the log instead would leak them and leave customers without a key.
 * For local development, MAIL_DEV_LOG=1 allows exactly that.
 */
export function createMailer(env: Record<string, string | undefined>): (mail: Mail) => Promise<void> {
  const { RESEND_API_KEY: apiKey, MAIL_FROM: from, MAIL_REPLY_TO: replyTo } = env;
  if (apiKey && from) return (mail) => sendWithResend(mail, apiKey, from, replyTo);

  if (env.MAIL_DEV_LOG === "1") {
    return async (mail) => console.log(`[email:dev] from=${mail.from ?? "(MAIL_FROM)"} to=${mail.to} subject=${mail.subject}\n${mail.text}`);
  }
  const missing = [!apiKey && "RESEND_API_KEY", !from && "MAIL_FROM"].filter(Boolean).join(" and ");
  throw new Error(`missing env var ${missing} (for local development, set MAIL_DEV_LOG=1 to print mail to the log)`);
}

async function sendWithResend(mail: Mail, apiKey: string, from: string, replyTo?: string): Promise<void> {
  const reply = mail.replyTo ?? replyTo;
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      from: mail.from ?? from,
      to: mail.to,
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
      reply_to: reply ? [reply] : undefined, // undefined is left out of the JSON
    }),
  });
  if (!res.ok) throw new Error(`mail provider returned ${res.status}: ${await res.text()}`);
}
