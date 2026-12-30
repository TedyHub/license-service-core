// The email that tells the owner about a sale.
import type Stripe from "stripe";
import type { Mail } from "./app";

export function saleEmail(
  productName: string,
  session: Stripe.Checkout.Session,
): Pick<Mail, "subject" | "text" | "replyTo"> {
  const customer = session.customer_details;
  const total = money(session.amount_total, session.currency);
  const tax = money(session.total_details?.amount_tax, session.currency);
  const payment =
    typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id;
  const test = session.livemode === false;

  const facts: Array<[label: string, value: string | null | undefined]> = [
    ["Product", productName],
    ["Total", total && (tax ? `${total}, including ${tax} tax` : total)],
    ["Customer", customer?.name],
    ["Email", customer?.email],
    ["Country", customer?.address?.country],
    ["Payment", payment],
    ["Stripe", !test && payment ? `https://dashboard.stripe.com/payments/${payment}` : null],
  ];

  return {
    subject: `${test ? "[Test] " : ""}${productName} sold${total ? `: ${total}` : ""}`,
    text: [
      ...facts.filter(([, value]) => value).map(([label, value]) => `${label}: ${value}`),
      "",
      "The license key has been emailed to the customer. Reply to this email to write to them.",
    ].join("\n"),
    replyTo: customer?.email ?? undefined,
  };
}

/** Stripe counts in the smallest unit of a currency: cents, but whole yen. */
function money(amount: number | null | undefined, currency: string | null | undefined): string | null {
  if (typeof amount !== "number" || !currency) return null;
  const code = currency.toUpperCase();
  const digits =
    new Intl.NumberFormat("en", { style: "currency", currency: code }).resolvedOptions().maximumFractionDigits ?? 2;
  return `${code} ${(amount / 10 ** digits).toFixed(digits)}`;
}
