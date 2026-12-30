// The email with the license key: one design for all products. Email clients
// ignore most CSS, hence tables and inline styles; no images, so nothing is
// missing when a client blocks them.
import type { Mail } from "./app";

export interface EmailedLicense {
  key: string;
  activation_limit: number | null;
  expires_at: Date | null;
  created_at: Date;
}

export interface KeyEmail {
  /** "purchase": right after the payment. "recovery": the customer asked for the key again. */
  reason: "purchase" | "recovery";
  productName: string;
  licenses: EmailedLicense[];
  /** Shown as the address for questions, if there is one. */
  supportEmail?: string;
}

const PAPER = "#f2f5f3";
const PANEL = "#ffffff";
const INK = "#16302b";
const BODY = "#27403b";
const MUTED = "#5b716c";
const RULE = "#c7d2cd";
const KEY = "#0b6b4f";
const KEY_BG = "#ddf0e6";
const SANS = "-apple-system,BlinkMacSystemFont,'Segoe UI','Helvetica Neue',Arial,sans-serif";
const MONO = "ui-monospace,'SF Mono',Menlo,Consolas,'Courier New',monospace";

export function keyEmail(mail: KeyEmail): Pick<Mail, "subject" | "text" | "html"> {
  const { productName, licenses, supportEmail } = mail;
  const bought = mail.reason === "purchase";
  const keys = licenses.length === 1 ? "key" : "keys";

  const title = bought ? `Thanks for buying ${productName}` : `Your ${productName} license ${keys}`;
  const intro = bought
    ? `This is your license key. Open ${productName}, go to the License screen and paste it there.`
    : `You asked us to send your license ${keys} again. Open ${productName}, go to the License screen and paste ${licenses.length === 1 ? "it" : "one"} there.`;
  // What the license covers. A list of recovered keys stays a plain list.
  const facts = licenses.length === 1 ? factsOf(licenses[0]!) : [];
  const notes = [
    licenses.some((l) => l.activation_limit !== null) &&
      "Moving to a new computer? Deactivate the license on the old one first, and its place becomes free.",
    bought &&
      "Your receipt and invoice arrive in a separate email from Link, the payment service by Stripe. On your card statement the charge starts with LINK.COM*.",
  ].filter((n): n is string => Boolean(n));
  const help = "Questions, or a key that does not work? Reply to this email or write to";

  const text = [
    title,
    "",
    intro,
    "",
    ...licenses.map((l) => `  ${l.key}`),
    "",
    ...facts.map(([label, value]) => `${label}: ${value}`),
    ...(facts.length ? [""] : []),
    ...notes.flatMap((n) => [n, ""]),
    ...(supportEmail ? [`${help} ${supportEmail}.`] : []),
  ].join("\n");

  const p = (html: string, style = "") =>
    `<p style="margin:0 0 16px;font:400 16px/1.55 ${SANS};color:${BODY};${style}">${html}</p>`;

  const keyRows = licenses
    .map(
      (l, i) => `
        <tr><td class="key" align="center" bgcolor="${KEY_BG}" style="padding:26px 16px;background:${KEY_BG};${i ? `border-top:1px solid ${PANEL};` : ""}font:600 19px/1.4 ${MONO};color:${KEY};word-break:break-word;">${esc(l.key)}</td></tr>`,
    )
    .join("");

  const factRows = facts
    .map(
      ([label, value], i) => `
              <tr>
                <td style="padding:11px 16px 11px 0;${i ? `border-top:1px solid ${RULE};` : ""}font:400 15px/1.45 ${SANS};color:${MUTED};">${label}</td>
                <td align="right" style="padding:11px 0;${i ? `border-top:1px solid ${RULE};` : ""}font:600 15px/1.45 ${SANS};color:${INK};">${value}</td>
              </tr>`,
    )
    .join("");

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${esc(title)}</title>
<style>
  @media (max-width: 520px) {
    .outer { padding: 0 !important; }
    .pad { padding-left: 22px !important; padding-right: 22px !important; }
    .key { font-size: 15px !important; padding-left: 8px !important; padding-right: 8px !important; }
    .title { font-size: 25px !important; }
  }
</style>
</head>
<body style="margin:0;padding:0;background:${PAPER};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${PAPER}" style="background:${PAPER};">
  <tr><td class="outer" align="center" style="padding:36px 16px;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${PANEL}" style="max-width:560px;background:${PANEL};">
        <tr><td class="pad" style="padding:40px 40px 12px;">
          <h1 class="title" style="margin:0 0 14px;font:700 30px/1.15 ${SANS};letter-spacing:-0.02em;color:${INK};">${esc(title)}</h1>
          ${p(esc(intro))}
        </td></tr>${keyRows}
        <tr><td class="pad" style="padding:20px 40px 24px;">${
          facts.length
            ? `
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 22px;">${factRows}
            </table>`
            : ""
        }
          ${notes.map((n) => p(unlinked(esc(n)))).join("\n          ")}
          ${supportEmail ? p(`${help} <a href="mailto:${esc(supportEmail)}" style="color:${KEY};">${esc(supportEmail)}</a>.`) : ""}
        </td></tr>
    </table>
  </td></tr>
</table>
</body>
</html>`;

  return { subject: `Your ${productName} license ${keys}`, text, html };
}

/** Invisible characters around the dot, so that mail clients do not make it a link. */
function unlinked(html: string): string {
  return html.replaceAll("LINK.COM", "LINK&zwnj;.&zwnj;COM");
}

function factsOf(l: EmailedLicense): Array<[label: string, value: string]> {
  const n = l.activation_limit;
  return [
    ["Works on", n === null ? "Any number of computers" : n === 1 ? "1 computer" : `Up to ${n} computers`],
    ["Valid", l.expires_at ? `Until ${day(l.expires_at)}` : "Does not expire"],
    ["Purchased", day(l.created_at)],
  ];
}

function day(date: Date): string {
  return date.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}

function esc(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}
