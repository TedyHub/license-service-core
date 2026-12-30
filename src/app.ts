import { Hono } from "hono";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Sql, TransactionSql } from "postgres";

/** A connection or an open transaction: helpers accept either. */
type Db = Sql | TransactionSql;
import type Stripe from "stripe";
import { keyEmail, type EmailedLicense } from "./key-email";
import { rateLimit, type RateLimitOptions } from "./rate-limit";
import { saleEmail } from "./sale-email";

// ---------------------------------------------------------------------------
// Dependencies (injected so tests can run without Stripe or a mail provider)
// ---------------------------------------------------------------------------

export interface Mail {
  /** The product's own sender. Without it the mailer uses its default (MAIL_FROM). */
  from?: string;
  /** Where a reply goes. Without it the mailer uses its default (MAIL_REPLY_TO). */
  replyTo?: string;
  to: string;
  subject: string;
  text: string;
  html?: string;
}

/** The Stripe calls this service needs. A real `new Stripe(key)` satisfies it. */
export interface StripeLike {
  webhooks: {
    constructEventAsync(payload: string, header: string, secret: string): Promise<Stripe.Event>;
  };
  checkout: {
    sessions: {
      listLineItems(
        id: string,
        params?: { limit?: number },
      ): PromiseLike<{ data: Array<Pick<Stripe.LineItem, "price">> }>;
    };
  };
  paymentIntents: {
    retrieve(
      id: string,
      params?: { expand?: string[] },
    ): PromiseLike<{ latest_charge: string | Pick<Stripe.Charge, "refunded"> | null }>;
  };
}

export interface Deps {
  sql: Sql;
  stripe: StripeLike;
  stripeWebhookSecret: string;
  sendEmail: (mail: Mail) => Promise<void>;
  /** Where customers can write with questions; shown in the key emails. */
  supportEmail?: string;
  /** Where to email the owner about each sale. */
  salesEmail?: string;
  /** How to tell clients apart for the rate limits (see src/rate-limit.ts). */
  rateLimit?: RateLimitOptions;
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

interface ProductRow {
  id: number;
  slug: string;
  name: string;
  activation_limit: number | null;
  ls_product_id: string | null; // bigint comes back as string
  stripe_product_id: string | null;
  stripe_payment_link_url: string | null;
  mail_from: string | null;
}

interface LicenseRow {
  id: string;
  product_id: number;
  key: string;
  status: "active" | "disabled";
  activation_limit: number | null;
  expires_at: Date | null;
  customer_email: string;
  customer_name: string | null;
  ls_license_key_id: string | null;
  ls_order_id: string | null;
  key_emailed_at: Date | null;
  claim_expires_at: Date | null;
  created_at: Date;
}

interface ActivationRow {
  id: string;
  name: string;
  created_at: Date;
}

// ---------------------------------------------------------------------------
// Lemon Squeezy-compatible response shapes
//
// Error strings are the ones Lemon Squeezy documents; installed clients match
// on them ("activation limit", "not found"), so keep them verbatim.
// ---------------------------------------------------------------------------

const ERR = {
  keyNotFound: "license_key not found.",
  instanceNotFound: "instance_id not found.",
  disabled: "This license key is disabled.",
  expired: "This license key is expired.",
  limit: "This license key has reached the activation limit.",
} as const;

type Status = 200 | 400 | 404 | 422;

/**
 * How long after the purchase the app can still collect its key by itself.
 * After that the customer uses the key from the email. Kept short because a
 * /buy link made by someone else lets that person collect the key.
 */
const CLAIM_WINDOW_MINUTES = 60;

/** At most one recovery email per product and address in this time. */
const RECOVERY_COOLDOWN_MINUTES = 15;

/** Request body limits. Stripe events are larger than anything the apps send. */
const MAX_BODY_BYTES = 64 * 1024;
const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;

const MAX_INSTANCE_NAME_LENGTH = 255;

/** A purchase reference is the lower-case hex SHA-256 of the app's secret. */
const CLAIM_REF_RE = /^[0-9a-f]{64}$/;

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
type Reply = [Status, Record<string, unknown>];

function isExpired(l: LicenseRow): boolean {
  return l.expires_at !== null && l.expires_at.getTime() <= Date.now();
}

function licenseKeyJson(l: LicenseRow, usage: number) {
  const status =
    l.status === "disabled" ? "disabled" : isExpired(l) ? "expired" : usage > 0 ? "active" : "inactive";
  return {
    id: l.ls_license_key_id ? Number(l.ls_license_key_id) : 0,
    status,
    key: l.key,
    activation_limit: l.activation_limit,
    activation_usage: usage,
    created_at: l.created_at.toISOString(),
    expires_at: l.expires_at ? l.expires_at.toISOString() : null,
  };
}

function instanceJson(a: ActivationRow) {
  return { id: a.id, name: a.name, created_at: a.created_at.toISOString() };
}

function metaJson(l: LicenseRow, p: ProductRow) {
  return {
    // Imported products keep their Lemon Squeezy product id, so a client that
    // compares meta.product_id against a hard-coded value keeps working.
    product_id: p.ls_product_id ? Number(p.ls_product_id) : p.id,
    product_name: p.name,
    order_id: l.ls_order_id ? Number(l.ls_order_id) : null,
    customer_name: l.customer_name,
    customer_email: l.customer_email,
  };
}

/** Accepts form-encoded bodies (what Lemon Squeezy clients send) and JSON. */
export async function readParams(c: Context): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const contentType = c.req.header("content-type") ?? "";
  let raw: Record<string, unknown> = {};
  try {
    raw = contentType.includes("application/json") ? await c.req.json() : await c.req.parseBody();
  } catch {
    // malformed body -> treated as "no params" -> 422 below
  }
  for (const [k, v] of Object.entries(raw ?? {})) {
    // Without zero bytes: Postgres cannot store them and answers with an error (a 500 here).
    if (typeof v === "string") out[k] = v.replaceAll("\0", "").trim();
  }
  return out;
}

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

export function createApp({ sql, stripe, stripeWebhookSecret, sendEmail, supportEmail, salesEmail, rateLimit: limits }: Deps) {
  const app = new Hono();

  // First, so a refused request costs nothing more.
  app.use("*", rateLimit(limits));

  const tooLarge = (c: Context) => c.json({ error: "request body too large" }, 413);
  const defaultLimit = bodyLimit({ maxSize: MAX_BODY_BYTES, onError: tooLarge });
  const webhookLimit = bodyLimit({ maxSize: MAX_WEBHOOK_BODY_BYTES, onError: tooLarge });
  app.use("*", (c, next) => (c.req.path === "/webhooks/stripe" ? webhookLimit : defaultLimit)(c, next));

  app.get("/healthz", async (c) => {
    await sql`select 1`;
    return c.json({ ok: true });
  });

  // --- lookups --------------------------------------------------------------

  async function findProduct(slug: string): Promise<ProductRow | undefined> {
    if (slug.includes("\0")) return undefined; // as in readParams: not a value Postgres accepts
    const [p] = await sql<ProductRow[]>`select * from products where slug = ${slug}`;
    return p;
  }

  /**
   * Key lookup is scoped to the product in the URL: a valid key for product A
   * is "not found" on product B's endpoint.
   */
  async function findLicense(
    db: Db,
    productId: number,
    key: string,
    lock = false,
  ): Promise<LicenseRow | undefined> {
    const [l] = await db<LicenseRow[]>`
      select * from licenses
      where product_id = ${productId} and lower(key) = lower(${key})
      ${lock ? db`for update` : db``}`;
    return l;
  }

  async function usageOf(db: Db, licenseId: string): Promise<number> {
    const [row] = await db<{ n: number }[]>`
      select count(*)::int as n from activations where license_id = ${licenseId}`;
    return row?.n ?? 0;
  }

  // --- POST /p/:product/v1/licenses/activate ---------------------------------

  app.post("/p/:product/v1/licenses/activate", async (c) => {
    const { license_key, instance_name } = await readParams(c);
    if (!license_key || !instance_name) {
      return c.json({ activated: false, error: "license_key and instance_name are required." }, 422);
    }
    if (instance_name.length > MAX_INSTANCE_NAME_LENGTH) {
      return c.json(
        { activated: false, error: `instance_name must be at most ${MAX_INSTANCE_NAME_LENGTH} characters.` },
        422,
      );
    }
    const product = await findProduct(c.req.param("product"));
    if (!product) return c.json({ activated: false, error: ERR.keyNotFound }, 404);

    const [status, body] = await sql.begin(async (tx): Promise<Reply> => {
      // Row lock: two simultaneous activations can't both take the last slot.
      const lic = await findLicense(tx, product.id, license_key, true);
      if (!lic) return [404, { activated: false, error: ERR.keyNotFound }];

      const base = (usage: number) => ({
        license_key: licenseKeyJson(lic, usage),
        meta: metaJson(lic, product),
      });
      let usage = await usageOf(tx, lic.id);

      if (lic.status === "disabled") return [400, { activated: false, error: ERR.disabled, ...base(usage) }];
      if (isExpired(lic)) return [400, { activated: false, error: ERR.expired, ...base(usage) }];

      // Deliberate difference from Lemon Squeezy: re-activating the same
      // machine (same instance_name) returns its existing activation instead
      // of burning another slot. Reinstalls stop eating the limit.
      const [existing] = await tx<ActivationRow[]>`
        select id, name, created_at from activations
        where license_id = ${lic.id} and name = ${instance_name}
        order by created_at desc limit 1`;
      if (existing) {
        return [200, { activated: true, error: null, ...base(usage), instance: instanceJson(existing) }];
      }

      if (lic.activation_limit !== null && usage >= lic.activation_limit) {
        return [400, { activated: false, error: ERR.limit, ...base(usage) }];
      }

      const [created] = await tx<ActivationRow[]>`
        insert into activations (license_id, name, last_validated_at)
        values (${lic.id}, ${instance_name}, now())
        returning id, name, created_at`;
      usage += 1;
      return [200, { activated: true, error: null, ...base(usage), instance: instanceJson(created!) }];
    });
    return c.json(body, status);
  });

  // --- POST /p/:product/v1/licenses/validate ---------------------------------

  app.post("/p/:product/v1/licenses/validate", async (c) => {
    const { license_key, instance_id } = await readParams(c);
    if (!license_key) return c.json({ valid: false, error: "license_key is required." }, 422);

    const product = await findProduct(c.req.param("product"));
    const lic = product && (await findLicense(sql, product.id, license_key));
    if (!product || !lic) return c.json({ valid: false, error: ERR.keyNotFound }, 404);

    const usage = await usageOf(sql, lic.id);
    const base = { license_key: licenseKeyJson(lic, usage), meta: metaJson(lic, product) };

    let instance: ActivationRow | undefined;
    if (instance_id) {
      [instance] = await sql<ActivationRow[]>`
        update activations set last_validated_at = now()
        where id = ${instance_id} and license_id = ${lic.id}
        returning id, name, created_at`;
      if (!instance) {
        return c.json({ valid: false, error: ERR.instanceNotFound, ...base, instance: null }, 404);
      }
    }

    const instanceOut = instance ? instanceJson(instance) : null;
    if (lic.status === "disabled") {
      return c.json({ valid: false, error: ERR.disabled, ...base, instance: instanceOut }, 400);
    }
    if (isExpired(lic)) {
      return c.json({ valid: false, error: ERR.expired, ...base, instance: instanceOut }, 400);
    }
    return c.json({ valid: true, error: null, ...base, instance: instanceOut });
  });

  // --- POST /p/:product/v1/licenses/deactivate -------------------------------

  app.post("/p/:product/v1/licenses/deactivate", async (c) => {
    const { license_key, instance_id } = await readParams(c);
    if (!license_key || !instance_id) {
      return c.json({ deactivated: false, error: "license_key and instance_id are required." }, 422);
    }
    const product = await findProduct(c.req.param("product"));
    const lic = product && (await findLicense(sql, product.id, license_key));
    if (!product || !lic) return c.json({ deactivated: false, error: ERR.keyNotFound }, 404);

    // Remembered in the same statement, for the Lemon Squeezy import.
    const removed = await sql`
      with removed as (
        delete from activations where id = ${instance_id} and license_id = ${lic.id} returning id
      ), remembered as (
        insert into removed_activations (id) select id from removed on conflict (id) do nothing
      )
      select id from removed`;
    const usage = await usageOf(sql, lic.id);
    const base = { license_key: licenseKeyJson(lic, usage), meta: metaJson(lic, product) };
    if (removed.length === 0) {
      return c.json({ deactivated: false, error: ERR.instanceNotFound, ...base }, 404);
    }
    return c.json({ deactivated: true, error: null, ...base });
  });

  // --- GET /p/:product/buy -----------------------------------------------------
  //
  // The one buy URL to put in apps and on the website. It redirects to the
  // product's Stripe Payment Link, so the checkout can change without an app
  // release. With ?ref=<sha256 of the app's secret> the reference travels to
  // Stripe as client_reference_id and comes back in the webhook.

  app.get("/p/:product/buy", async (c) => {
    const product = await findProduct(c.req.param("product"));
    if (!product?.stripe_payment_link_url) return c.text("Not found", 404);
    const target = new URL(product.stripe_payment_link_url);
    const ref = c.req.query("ref");
    if (ref && CLAIM_REF_RE.test(ref)) target.searchParams.set("client_reference_id", ref);
    return c.redirect(target.toString(), 302);
  });

  // --- POST /p/:product/v1/purchases/claim --------------------------------------
  //
  // The app polls this after the customer clicks Buy. `claim_secret` is the
  // random string the app generated; only its SHA-256 ever left the device
  // (in the buy URL), so whoever sees the URL, the browser history or the
  // Stripe dashboard still cannot collect the key.
  //
  //   { status: "pending" }                 not paid yet, or unknown secret
  //   { status: "ready", license_key }     paid: call /v1/licenses/activate next
  //   { status: "expired" }                claim window passed: use the emailed key
  //   { status: "revoked" }                refunded / disabled
  //
  // "ready" can be fetched repeatedly inside the window, so a crash between
  // receiving and saving the key loses nothing. Unknown secrets look exactly
  // like unpaid ones.

  app.post("/p/:product/v1/purchases/claim", async (c) => {
    const { claim_secret } = await readParams(c);
    if (!claim_secret || claim_secret.length < 32 || claim_secret.length > 200) {
      return c.json({ status: "invalid", error: "claim_secret must be 32-200 characters." }, 422);
    }
    const product = await findProduct(c.req.param("product"));
    if (!product) return c.json({ status: "pending" });

    const [lic] = await sql<Pick<LicenseRow, "key" | "status" | "claim_expires_at">[]>`
      select key, status, claim_expires_at from licenses
      where product_id = ${product.id} and claim_ref = ${await sha256Hex(claim_secret)}
      order by created_at desc limit 1`;
    if (!lic) return c.json({ status: "pending" });
    if (lic.status === "disabled") return c.json({ status: "revoked" });
    if (!lic.claim_expires_at || lic.claim_expires_at.getTime() <= Date.now()) {
      return c.json({ status: "expired" });
    }
    return c.json({ status: "ready", license_key: lic.key });
  });

  // --- POST /p/:product/recover  ("email me my key") -------------------------
  //
  // Answers 200 before looking anything up, so neither the status nor the
  // response time tells who is a customer. One address gets at most one mail
  // per cooldown, on top of the rate limit per client.

  app.post("/p/:product/recover", async (c) => {
    const { email } = await readParams(c);
    if (email) {
      sendRecoveryEmail(c.req.param("product"), email).catch((err) => console.error("[recover] failed", err));
    }
    return c.json({ ok: true });
  });

  async function sendRecoveryEmail(slug: string, email: string): Promise<void> {
    const product = await findProduct(slug);
    if (!product) return;
    const rows = await sql<(EmailedLicense & Pick<LicenseRow, "customer_email">)[]>`
      select key, customer_email, activation_limit, expires_at, created_at from licenses
      where product_id = ${product.id} and lower(customer_email) = lower(${email})
        and status = 'active'
      order by created_at`;
    if (rows.length === 0) return;

    // One statement, so simultaneous requests can't both start a cooldown.
    const started = await sql`
      insert into recovery_emails (product_id, email) values (${product.id}, lower(${email}))
      on conflict (product_id, email) do update set sent_at = now()
        where recovery_emails.sent_at <= now() - make_interval(mins => ${RECOVERY_COOLDOWN_MINUTES})
      returning 1`;
    if (started.length === 0) return;

    try {
      await sendEmail({
        from: product.mail_from ?? undefined,
        to: rows[0]!.customer_email, // the address on file, never the one typed into the form
        ...keyEmail({ reason: "recovery", productName: product.name, licenses: rows, supportEmail }),
      });
    } catch (err) {
      // Nothing was sent: let the customer try again right away.
      await sql`delete from recovery_emails where product_id = ${product.id} and email = lower(${email})`;
      throw err;
    }
  }

  // --- POST /webhooks/stripe -------------------------------------------------
  //
  // Every handler is idempotent (Stripe retries, and delivers out of order):
  //   - a license is keyed by (checkout session, product), so a retry finds
  //     the same row and the same key;
  //   - the key email is sent only while key_emailed_at is null;
  //   - disabling an already-disabled license is a no-op.
  // Returning non-2xx makes Stripe retry, which is what we want when the
  // database or the mail provider is down.

  app.post("/webhooks/stripe", async (c) => {
    const payload = await c.req.text();
    let event: Stripe.Event;
    try {
      event = await stripe.webhooks.constructEventAsync(
        payload,
        c.req.header("stripe-signature") ?? "",
        stripeWebhookSecret,
      );
    } catch {
      return c.json({ error: "invalid signature" }, 400);
    }

    switch (event.type) {
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded":
        await fulfillCheckout(event.data.object);
        break;
      case "charge.refunded":
        // `refunded` is true only for a FULL refund; partial refunds keep the key.
        if (event.data.object.refunded) {
          await disableByPaymentIntent(event.data.object.payment_intent, "refunded");
        }
        break;
      case "charge.dispute.closed":
        if (event.data.object.status === "lost") {
          await disableByPaymentIntent(event.data.object.payment_intent, "dispute_lost");
        }
        break;
      default:
        break; // this Stripe account also serves other products; ignore the rest
    }
    return c.json({ received: true });
  });

  async function fulfillCheckout(session: Stripe.Checkout.Session): Promise<void> {
    // Async methods (SEPA, Pix...) complete the session before the money
    // arrives; the key is issued on async_payment_succeeded instead.
    if (session.mode !== "payment" || session.payment_status !== "paid") return;

    const email = session.customer_details?.email;
    if (!email) {
      console.error(`[stripe] session ${session.id} has no customer email; no key issued`);
      return;
    }

    const items = await stripe.checkout.sessions.listLineItems(session.id, { limit: 100 });
    const stripeProductIds = [
      ...new Set(
        items.data
          .map((li) => (typeof li.price?.product === "string" ? li.price.product : li.price?.product?.id))
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    if (stripeProductIds.length === 0) return;

    // Sessions for products this service doesn't know are simply not ours.
    const products = await sql<ProductRow[]>`
      select * from products where stripe_product_id in ${sql(stripeProductIds)}`;
    if (products.length === 0) {
      // Or the product was set up with a wrong id: then a customer has paid and
      // gets no key, and this line is the only sign of it.
      console.warn(
        `[stripe] no key issued: paid session ${session.id} matches no products.stripe_product_id (${stripeProductIds.join(", ")})`,
      );
      return;
    }

    const paymentIntent =
      typeof session.payment_intent === "string" ? session.payment_intent : (session.payment_intent?.id ?? null);

    // Set by GET /p/<slug>/buy when the purchase was started from inside the
    // app. Anything else in this field (other integrations use it too) is ignored.
    const claimRef =
      session.client_reference_id && CLAIM_REF_RE.test(session.client_reference_id)
        ? session.client_reference_id
        : null;

    for (const product of products) {
      // New keys use the same UUID shape Lemon Squeezy used, so installed
      // apps (which validate the shape client-side) accept them unchanged.
      // NOTE: one key per product per checkout; line-item quantity is ignored.
      const [lic] = await sql<LicenseRow[]>`
        insert into licenses
          (product_id, key, activation_limit, customer_email, customer_name, source,
           stripe_checkout_session_id, stripe_payment_intent_id, claim_ref, claim_expires_at)
        values
          (${product.id}, ${crypto.randomUUID()}, ${product.activation_limit}, ${email},
           ${session.customer_details?.name ?? null}, 'stripe', ${session.id}, ${paymentIntent},
           ${claimRef}, ${claimRef ? sql`now() + make_interval(mins => ${CLAIM_WINDOW_MINUTES})` : null})
        on conflict (stripe_checkout_session_id, product_id)
          do update set stripe_payment_intent_id = excluded.stripe_payment_intent_id
        returning *`;

      if (lic && lic.status === "active" && !lic.key_emailed_at) {
        // The refund event may have arrived before this one and found no key
        // to disable. Asking Stripe AFTER the insert leaves no gap: a refund
        // from here on finds the row.
        if (paymentIntent && (await isRefunded(paymentIntent))) {
          await disableByPaymentIntent(paymentIntent, "refunded");
          continue;
        }
        await sendEmail({
          from: product.mail_from ?? undefined,
          to: lic.customer_email,
          ...keyEmail({ reason: "purchase", productName: product.name, licenses: [lic], supportEmail }),
        });
        await sql`update licenses set key_emailed_at = now() where id = ${lic.id}`;
        if (salesEmail) {
          // The customer has the key; a failure here must not make Stripe retry.
          await sendEmail({ to: salesEmail, ...saleEmail(product.name, session) }).catch((err) =>
            console.error(`[stripe] sale notification for session ${session.id} failed`, err),
          );
        }
      }
    }
  }

  async function isRefunded(paymentIntentId: string): Promise<boolean> {
    const { latest_charge: charge } = await stripe.paymentIntents.retrieve(paymentIntentId, {
      expand: ["latest_charge"],
    });
    return typeof charge === "object" && charge !== null && charge.refunded; // true only for a FULL refund
  }

  async function disableByPaymentIntent(
    paymentIntent: string | Stripe.PaymentIntent | null,
    reason: string,
  ): Promise<void> {
    const id = typeof paymentIntent === "string" ? paymentIntent : paymentIntent?.id;
    if (!id) return;
    await sql`
      update licenses set status = 'disabled', disabled_reason = ${reason}, disabled_at = now()
      where stripe_payment_intent_id = ${id} and status = 'active'`;
  }

  app.onError((err, c) => {
    console.error(err);
    return c.json({ error: "internal error" }, 500);
  });

  return app;
}
