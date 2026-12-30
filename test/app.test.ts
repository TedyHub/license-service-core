// Runs against a real Postgres:
//   TEST_DATABASE_URL=postgres://user:pass@127.0.0.1:5432/lic_test bun test
// The test database's public schema is DROPPED and recreated on every run.
import { beforeAll, beforeEach, afterAll, afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import postgres from "postgres";
import Stripe from "stripe";
import { Hono } from "hono";
import { createApp, type Mail, type StripeLike } from "../src/app";
import { clientOf } from "../src/rate-limit";
import { importFromLemonSqueezy } from "../scripts/import-lemonsqueezy";

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error("set TEST_DATABASE_URL (its public schema gets wiped)");

const sql = postgres(url, { onnotice: () => {} });
const stripeLib = new Stripe("sk_test_dummy"); // used only for signature math; no network
const WEBHOOK_SECRET = "whsec_test";

const sent: Mail[] = [];
let lineItemsBySession: Record<string, string[]> = {};
let mailShouldFail = false;
let mailAttempts = 0;
/** While set, sendEmail does not finish (a slow mail provider). */
let mailGate: Promise<void> | null = null;
/** Payment intents Stripe reports as fully refunded. */
const refundedIntents = new Set<string>();
let paymentLookupFails = false;

const stripe: StripeLike = {
  webhooks: stripeLib.webhooks,
  checkout: {
    sessions: {
      listLineItems: async (id) => ({
        data: (lineItemsBySession[id] ?? []).map((product) => ({ price: { product } as Stripe.Price })),
      }),
    },
  },
  paymentIntents: {
    retrieve: async (id) => {
      if (paymentLookupFails) throw new Error("stripe down");
      return { latest_charge: { refunded: refundedIntents.has(id) } };
    },
  },
};

const sendEmail = async (m: Mail) => {
  mailAttempts++;
  if (mailGate) await mailGate;
  if (mailShouldFail) throw new Error("mail down");
  sent.push(m);
};
const app = createApp({
  sql,
  stripe,
  stripeWebhookSecret: WEBHOOK_SECRET,
  sendEmail,
});

// A key the way Lemon Squeezy issued it (lower-case) ...
const LS_KEY = "9e6c21fb-7e70-4638-8353-3d219781a2d9";
// ... and the way the installed Windows app sends it (upper-cased).
const LS_KEY_UPPER = LS_KEY.toUpperCase();
const LS_INSTANCE = "47596ad9-a811-4ebf-ac8a-03fc7b6d2a17";
const WIN = "/p/photopiper-windows/v1/licenses";
const MAC = "/p/photopiper-mac/v1/licenses";

/** Form-encoded POST, exactly what the Tauri client (reqwest `.form()`) sends. */
async function form(path: string, fields: Record<string, string>) {
  const res = await app.request(path, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
  return { status: res.status, body: (await res.json()) as any };
}

async function webhook(event: object, secret = WEBHOOK_SECRET, service = app) {
  const payload = JSON.stringify(event);
  const header = await stripeLib.webhooks.generateTestHeaderStringAsync({ payload, secret });
  const res = await service.request("/webhooks/stripe", {
    method: "POST",
    headers: { "stripe-signature": header, "content-type": "application/json" },
    body: payload,
  });
  return res.status;
}

/** Waits for work the service does after it has answered. */
async function until(what: string, done: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 2000;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
    await Bun.sleep(5);
  }
}

async function count(where: string): Promise<number> {
  const rows = await sql.unsafe<{ n: number }[]>(`select count(*)::int as n from ${where}`);
  return rows[0]?.n ?? -1;
}

function checkoutCompleted(sessionId: string, over: Record<string, unknown> = {}) {
  return {
    id: `evt_${sessionId}`,
    object: "event",
    type: "checkout.session.completed",
    data: {
      object: {
        id: sessionId,
        object: "checkout.session",
        mode: "payment",
        payment_status: "paid",
        payment_intent: `pi_${sessionId}`,
        customer_details: { email: "buyer@example.com", name: "Buyer" },
        ...over,
      },
    },
  };
}

beforeAll(async () => {
  await sql.unsafe("drop schema public cascade; create schema public;");
  await sql.unsafe(await Bun.file(new URL("../schema.sql", import.meta.url)).text());
});

beforeEach(async () => {
  sent.length = 0;
  lineItemsBySession = {};
  mailShouldFail = false;
  mailAttempts = 0;
  mailGate = null;
  refundedIntents.clear();
  paymentLookupFails = false;
  await sql`truncate activations, licenses, products, removed_activations restart identity cascade`;
  await sql`
    insert into products (slug, name, activation_limit, ls_product_id, stripe_product_id, stripe_payment_link_url) values
      ('photopiper-windows', 'PhotoPiper for Windows', 2, 1055174, 'prod_win', 'https://buy.stripe.com/test_win'),
      ('photopiper-mac',     'PhotoPiper for Mac',     2, 2000001, 'prod_mac', null)`;
  // One imported Lemon Squeezy key with one existing activation.
  const [lic] = await sql`
    insert into licenses (product_id, key, activation_limit, customer_email, customer_name, source, ls_license_key_id, ls_order_id)
    values (1, ${LS_KEY}, 2, 'old@example.com', 'Old Customer', 'lemonsqueezy', 501, 9001)
    returning id`;
  await sql`insert into activations (id, license_id, name) values (${LS_INSTANCE}, ${lic!.id}, 'machine-old')`;
});

afterAll(async () => {
  await sql.end();
});

describe("existing Lemon Squeezy customers", () => {
  test("installed app validates with its stored (upper-cased) key and old instance_id", async () => {
    const r = await form(`${WIN}/validate`, { license_key: LS_KEY_UPPER, instance_id: LS_INSTANCE });
    expect(r.status).toBe(200);
    expect(r.body.valid).toBe(true);
    expect(r.body.error).toBeNull();
    expect(r.body.instance.id).toBe(LS_INSTANCE);
    expect(r.body.license_key).toMatchObject({ id: 501, status: "active", activation_limit: 2, activation_usage: 1 });
    expect(r.body.meta.product_id).toBe(1055174); // the Lemon Squeezy product id is preserved
  });

  test("validate without instance_id works too", async () => {
    const r = await form(`${WIN}/validate`, { license_key: LS_KEY });
    expect(r.body.valid).toBe(true);
    expect(r.body.instance).toBeNull();
  });

  test("JSON bodies are accepted as well as form bodies", async () => {
    const res = await app.request(`${WIN}/validate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ license_key: LS_KEY, instance_id: LS_INSTANCE }),
    });
    expect(((await res.json()) as any).valid).toBe(true);
  });
});

describe("activate", () => {
  test("new machine gets an instance; same machine again reuses it", async () => {
    const a = await form(`${WIN}/activate`, { license_key: LS_KEY_UPPER, instance_name: "machine-new" });
    expect(a.status).toBe(200);
    expect(a.body.activated).toBe(true);
    expect(a.body.license_key.activation_usage).toBe(2);

    const again = await form(`${WIN}/activate`, { license_key: LS_KEY, instance_name: "machine-new" });
    expect(again.body.activated).toBe(true);
    expect(again.body.instance.id).toBe(a.body.instance.id);
    expect(again.body.license_key.activation_usage).toBe(2); // no slot burned
  });

  test("limit reached -> 400 with the message the client matches on", async () => {
    await form(`${WIN}/activate`, { license_key: LS_KEY, instance_name: "machine-2" });
    const r = await form(`${WIN}/activate`, { license_key: LS_KEY, instance_name: "machine-3" });
    expect(r.status).toBe(400);
    expect(r.body.activated).toBe(false);
    expect(r.body.error.toLowerCase()).toContain("activation limit");
  });

  test("concurrent activations cannot exceed the limit", async () => {
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        form(`${WIN}/activate`, { license_key: LS_KEY, instance_name: `race-${i}` }),
      ),
    );
    expect(results.filter((r) => r.body.activated).length).toBe(1); // 1 slot was free
    expect(await count("activations")).toBe(2);
  });

  test("unknown key -> 404 'not found'", async () => {
    const r = await form(`${WIN}/activate`, {
      license_key: "00000000-0000-4000-8000-000000000000",
      instance_name: "m",
    });
    expect(r.status).toBe(404);
    expect(r.body.error).toContain("not found");
  });

  test("a key for another product does not unlock this one", async () => {
    const r = await form(`${MAC}/activate`, { license_key: LS_KEY, instance_name: "m" });
    expect(r.status).toBe(404);
    expect(r.body.activated).toBe(false);
    const v = await form(`${MAC}/validate`, { license_key: LS_KEY, instance_id: LS_INSTANCE });
    expect(v.body.valid).toBe(false);
  });

  test("missing params -> 422, never a 500", async () => {
    const r = await form(`${WIN}/activate`, { license_key: LS_KEY });
    expect(r.status).toBe(422);
    expect(r.body.activated).toBe(false);
  });
});

describe("input size limits", () => {
  const post = (path: string, body: string) =>
    app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body });

  test("an oversized request body -> 413", async () => {
    const res = await post(`${WIN}/validate`, JSON.stringify({ license_key: "x".repeat(100_000) }));
    expect(res.status).toBe(413);
  });

  test("a zero byte in a parameter or in the product name -> an ordinary answer, never a 500", async () => {
    const bad = await form(`${WIN}/validate`, { license_key: "no-such-key\u0000" });
    expect(bad.status).toBe(404);
    const product = await form("/p/photopiper%00windows/v1/licenses/validate", { license_key: LS_KEY });
    expect(product.status).toBe(404);
    const recover = await form("/p/photopiper-windows/recover", { email: "a\u0000@example.com" });
    expect(recover.status).toBe(200);
  });

  test("instance_name over 255 characters -> 422 and nothing stored", async () => {
    const r = await form(`${WIN}/activate`, { license_key: LS_KEY, instance_name: "x".repeat(256) });
    expect(r.status).toBe(422);
    expect(r.body.activated).toBe(false);
    expect(await count("activations")).toBe(1); // only the fixture row
  });

  test("instance_name of exactly 255 characters is accepted", async () => {
    const r = await form(`${WIN}/activate`, { license_key: LS_KEY, instance_name: "x".repeat(255) });
    expect(r.body.activated).toBe(true);
  });

  test("a large Stripe event still gets through", async () => {
    lineItemsBySession = { cs_big: ["prod_win"] };
    expect(await webhook(checkoutCompleted("cs_big", { metadata: { note: "x".repeat(200_000) } }))).toBe(200);
    expect(sent.length).toBe(1);
  });

  test("a webhook body over 1 MB -> 413", async () => {
    expect((await post("/webhooks/stripe", "x".repeat(1024 * 1024 + 1))).status).toBe(413);
  });
});

describe("validate / deactivate", () => {
  test("unknown instance -> 404, valid:false", async () => {
    const r = await form(`${WIN}/validate`, { license_key: LS_KEY, instance_id: "nope" });
    expect(r.status).toBe(404);
    expect(r.body.valid).toBe(false);
    expect(r.body.error).toBe("instance_id not found.");
  });

  test("deactivate frees the slot and the instance stops validating", async () => {
    const d = await form(`${WIN}/deactivate`, { license_key: LS_KEY_UPPER, instance_id: LS_INSTANCE });
    expect(d.status).toBe(200);
    expect(d.body.deactivated).toBe(true);
    expect(d.body.license_key.activation_usage).toBe(0);

    const v = await form(`${WIN}/validate`, { license_key: LS_KEY, instance_id: LS_INSTANCE });
    expect(v.body.valid).toBe(false);

    const again = await form(`${WIN}/deactivate`, { license_key: LS_KEY, instance_id: LS_INSTANCE });
    expect(again.status).toBe(404);
    expect(again.body.deactivated).toBe(false);
  });

  test("disabled key -> valid:false and cannot be activated", async () => {
    await sql`update licenses set status = 'disabled' where key = ${LS_KEY}`;
    const v = await form(`${WIN}/validate`, { license_key: LS_KEY, instance_id: LS_INSTANCE });
    expect(v.status).toBe(400);
    expect(v.body.valid).toBe(false);
    expect(v.body.license_key.status).toBe("disabled");
    const a = await form(`${WIN}/activate`, { license_key: LS_KEY, instance_name: "m" });
    expect(a.body.activated).toBe(false);
  });

  test("expired key -> valid:false", async () => {
    await sql`update licenses set expires_at = now() - interval '1 day' where key = ${LS_KEY}`;
    const v = await form(`${WIN}/validate`, { license_key: LS_KEY });
    expect(v.body.valid).toBe(false);
    expect(v.body.license_key.status).toBe("expired");
  });
});

describe("stripe webhook", () => {
  test("rejects a bad signature", async () => {
    expect(await webhook(checkoutCompleted("cs_1"), "whsec_wrong")).toBe(400);
    expect(await count("licenses where source = 'stripe'")).toBe(0);
  });

  test("paid checkout issues one key, emails it once, and the key activates", async () => {
    lineItemsBySession = { cs_1: ["prod_win"] };
    expect(await webhook(checkoutCompleted("cs_1"))).toBe(200);
    expect(await webhook(checkoutCompleted("cs_1"))).toBe(200); // Stripe retry / duplicate delivery

    const rows = await sql`select * from licenses where source = 'stripe'`;
    expect(rows.length).toBe(1);
    expect(rows[0]!.customer_email).toBe("buyer@example.com");
    expect(rows[0]!.activation_limit).toBe(2);
    expect(rows[0]!.key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(sent.length).toBe(1);
    expect(sent[0]!.to).toBe("buyer@example.com");
    expect(sent[0]!.text).toContain(rows[0]!.key);
    expect(sent[0]!.html).toContain(rows[0]!.key);
    expect(sent[0]!.html).toContain("Up to 2 computers"); // the limit of this product

    const a = await form(`${WIN}/activate`, { license_key: rows[0]!.key.toUpperCase(), instance_name: "m1" });
    expect(a.body.activated).toBe(true);
  });

  test("mail failure -> 500, and the retry sends the SAME key", async () => {
    lineItemsBySession = { cs_2: ["prod_win"] };
    mailShouldFail = true;
    expect(await webhook(checkoutCompleted("cs_2"))).toBe(500);
    const [first] = await sql`select key, key_emailed_at from licenses where stripe_checkout_session_id = 'cs_2'`;
    expect(first!.key_emailed_at).toBeNull();

    mailShouldFail = false;
    expect(await webhook(checkoutCompleted("cs_2"))).toBe(200);
    expect(sent.length).toBe(1);
    expect(sent[0]!.text).toContain(first!.key);
  });

  test("unpaid (async) session issues nothing until async_payment_succeeded", async () => {
    lineItemsBySession = { cs_3: ["prod_win"] };
    expect(await webhook(checkoutCompleted("cs_3", { payment_status: "unpaid" }))).toBe(200);
    expect(sent.length).toBe(0);
    const paid = { ...checkoutCompleted("cs_3"), type: "checkout.session.async_payment_succeeded" };
    expect(await webhook(paid)).toBe(200);
    expect(sent.length).toBe(1);
  });

  test("checkouts for other products on the same Stripe account are ignored", async () => {
    lineItemsBySession = { cs_4: ["prod_some_other_saas"] };
    expect(await webhook(checkoutCompleted("cs_4"))).toBe(200);
    expect(await webhook(checkoutCompleted("cs_5", { mode: "subscription" }))).toBe(200);
    expect(sent.length).toBe(0);
  });

  test("a paid checkout that matches no product is logged with the ids needed to fix it", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      lineItemsBySession = { cs_typo: ["prod_typo"], cs_known: ["prod_win"] };
      expect(await webhook(checkoutCompleted("cs_typo"))).toBe(200);
      expect(warn).toHaveBeenCalledTimes(1);
      const line = String(warn.mock.calls[0]?.[0]);
      expect(line).toContain("cs_typo");
      expect(line).toContain("prod_typo");
      expect(line).not.toContain("buyer@example.com"); // no customer data in the log

      await webhook(checkoutCompleted("cs_known"));
      expect(warn).toHaveBeenCalledTimes(1); // a matched sale is not logged
    } finally {
      warn.mockRestore();
    }
  });

  test("full refund disables the key; partial refund does not", async () => {
    lineItemsBySession = { cs_6: ["prod_win"] };
    await webhook(checkoutCompleted("cs_6"));
    const [lic] = await sql`select key from licenses where stripe_checkout_session_id = 'cs_6'`;
    const charge = (refunded: boolean) => ({
      id: "evt_refund",
      object: "event",
      type: "charge.refunded",
      data: { object: { id: "ch_1", object: "charge", refunded, payment_intent: "pi_cs_6" } },
    });

    expect(await webhook(charge(false))).toBe(200);
    expect((await form(`${WIN}/validate`, { license_key: lic!.key })).body.valid).toBe(true);

    expect(await webhook(charge(true))).toBe(200);
    const v = await form(`${WIN}/validate`, { license_key: lic!.key });
    expect(v.body.valid).toBe(false);
    const [row] = await sql`select disabled_reason from licenses where key = ${lic!.key}`;
    expect(row!.disabled_reason).toBe("refunded");
  });

  test("a refund delivered before the checkout event leaves no working key", async () => {
    lineItemsBySession = { cs_8: ["prod_win"] };
    refundedIntents.add("pi_cs_8");
    await webhook({
      id: "evt_early", object: "event", type: "charge.refunded",
      data: { object: { id: "ch_8", object: "charge", refunded: true, payment_intent: "pi_cs_8" } },
    });
    expect(await webhook(checkoutCompleted("cs_8"))).toBe(200);
    const [row] = await sql`select status, disabled_reason from licenses where stripe_checkout_session_id = 'cs_8'`;
    expect(row).toMatchObject({ status: "disabled", disabled_reason: "refunded" });
    expect(sent.length).toBe(0);
  });

  test("a key refunded while its email was failing is not emailed on the retry", async () => {
    lineItemsBySession = { cs_9: ["prod_win"] };
    mailShouldFail = true;
    expect(await webhook(checkoutCompleted("cs_9"))).toBe(500);
    await webhook({
      id: "evt_mid", object: "event", type: "charge.refunded",
      data: { object: { id: "ch_9", object: "charge", refunded: true, payment_intent: "pi_cs_9" } },
    });
    mailShouldFail = false;
    expect(await webhook(checkoutCompleted("cs_9"))).toBe(200);
    expect(sent.length).toBe(0);
  });

  test("Stripe unreachable for the refund check -> 500, and the retry emails the key", async () => {
    lineItemsBySession = { cs_10: ["prod_win"] };
    paymentLookupFails = true;
    expect(await webhook(checkoutCompleted("cs_10"))).toBe(500);
    expect(sent.length).toBe(0);
    paymentLookupFails = false;
    expect(await webhook(checkoutCompleted("cs_10"))).toBe(200);
    expect(sent.length).toBe(1);
  });

  test("lost dispute disables the key", async () => {
    lineItemsBySession = { cs_7: ["prod_win"] };
    await webhook(checkoutCompleted("cs_7"));
    await webhook({
      id: "evt_dp",
      object: "event",
      type: "charge.dispute.closed",
      data: { object: { id: "dp_1", object: "dispute", status: "lost", payment_intent: "pi_cs_7" } },
    });
    const [row] = await sql`select status, disabled_reason from licenses where stripe_checkout_session_id = 'cs_7'`;
    expect(row).toMatchObject({ status: "disabled", disabled_reason: "dispute_lost" });
  });
});

describe("sale notification to the owner", () => {
  const OWNER = "owner@example.com";
  const withOwner = (send = sendEmail) =>
    createApp({ sql, stripe, stripeWebhookSecret: WEBHOOK_SECRET, sendEmail: send, salesEmail: OWNER });
  const sale = (id: string, over: Record<string, unknown> = {}) =>
    checkoutCompleted(id, {
      livemode: true,
      currency: "usd",
      amount_total: 2419,
      total_details: { amount_tax: 420 },
      customer_details: { email: "buyer@example.com", name: "Buyer", address: { country: "CZ" } },
      ...over,
    });

  test("one mail per sale, with what was sold and to whom, but not the key", async () => {
    lineItemsBySession = { cs_s1: ["prod_win"] };
    const service = withOwner();
    expect(await webhook(sale("cs_s1"), WEBHOOK_SECRET, service)).toBe(200);
    expect(await webhook(sale("cs_s1"), WEBHOOK_SECRET, service)).toBe(200); // Stripe delivers twice

    expect(sent.map((m) => m.to)).toEqual(["buyer@example.com", OWNER]); // the customer comes first
    const [row] = await sql`select l.key, p.name from licenses l join products p on p.id = l.product_id`;
    const mail = sent[1]!;
    expect(mail.subject).toBe(`${row!.name} sold: USD 24.19`);
    expect(mail.replyTo).toBe("buyer@example.com");
    for (const part of ["Buyer", "buyer@example.com", "CZ", "USD 24.19", "USD 4.20", "pi_cs_s1"]) {
      expect(mail.text).toContain(part);
    }
    expect(mail.text).not.toContain(row!.key);
  });

  test("a sandbox sale is marked, and missing details are left out", async () => {
    lineItemsBySession = { cs_s2: ["prod_win"] };
    await webhook(checkoutCompleted("cs_s2", { livemode: false }), WEBHOOK_SECRET, withOwner());
    expect(sent[1]!.subject).toMatch(/^\[Test\] .+ sold$/);
    expect(sent[1]!.text).not.toMatch(/undefined|null|NaN/);
  });

  test("a failed notification neither fails the webhook nor sends the key again", async () => {
    lineItemsBySession = { cs_s3: ["prod_win"] };
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      const service = withOwner(async (m) => {
        if (m.to === OWNER) throw new Error("mail down");
        await sendEmail(m);
      });
      expect(await webhook(sale("cs_s3"), WEBHOOK_SECRET, service)).toBe(200);
      expect(await webhook(sale("cs_s3"), WEBHOOK_SECRET, service)).toBe(200);
      expect(sent.map((m) => m.to)).toEqual(["buyer@example.com"]);
      expect(error).toHaveBeenCalledTimes(1);
    } finally {
      error.mockRestore();
    }
  });

  test("a purchase already refunded is not announced", async () => {
    lineItemsBySession = { cs_s4: ["prod_win"] };
    refundedIntents.add("pi_cs_s4");
    await webhook(sale("cs_s4"), WEBHOOK_SECRET, withOwner());
    expect(sent.length).toBe(0);
  });
});

describe("in-app purchase hand-off (no key copying)", () => {
  // What the app does: make a random secret, keep it, put only its SHA-256 in the buy URL.
  const SECRET = "3f9c0b6a51d24e7f8a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f6071";
  const REF = new Bun.CryptoHasher("sha256").update(SECRET).digest("hex");
  const claim = (secret: string, product = "photopiper-windows") =>
    form(`/p/${product}/v1/purchases/claim`, { claim_secret: secret });

  test("GET /buy redirects to the payment link and carries the reference", async () => {
    const res = await app.request(`/p/photopiper-windows/buy?ref=${REF}`);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`https://buy.stripe.com/test_win?client_reference_id=${REF}`);

    const plain = await app.request("/p/photopiper-windows/buy");
    expect(plain.headers.get("location")).toBe("https://buy.stripe.com/test_win");

    // A malformed ref is dropped, never forwarded.
    const bad = await app.request("/p/photopiper-windows/buy?ref=%22%3E%3Cscript%3E");
    expect(bad.headers.get("location")).toBe("https://buy.stripe.com/test_win");

    expect((await app.request("/p/photopiper-mac/buy")).status).toBe(404); // no payment link set
    expect((await app.request("/p/nope/buy")).status).toBe(404);
  });

  test("pending -> ready after payment; the key activates; the email still goes out", async () => {
    expect((await claim(SECRET)).body).toEqual({ status: "pending" });

    lineItemsBySession = { cs_claim: ["prod_win"] };
    expect(await webhook(checkoutCompleted("cs_claim", { client_reference_id: REF }))).toBe(200);

    const ready = await claim(SECRET);
    expect(ready.status).toBe(200);
    expect(ready.body.status).toBe("ready");
    const [row] = await sql`select key from licenses where stripe_checkout_session_id = 'cs_claim'`;
    expect(ready.body.license_key).toBe(row!.key);

    // Asking again inside the window returns the same key (app crashed before saving it).
    expect((await claim(SECRET)).body).toEqual(ready.body);

    const a = await form(`${WIN}/activate`, { license_key: ready.body.license_key, instance_name: "this-pc" });
    expect(a.body.activated).toBe(true);

    expect(sent.length).toBe(1); // fallback email is unchanged
    expect(sent[0]!.text).toContain(row!.key);
  });

  test("the reference alone (what the browser and Stripe see) cannot collect the key", async () => {
    lineItemsBySession = { cs_claim2: ["prod_win"] };
    await webhook(checkoutCompleted("cs_claim2", { client_reference_id: REF }));
    expect((await claim(REF)).body).toEqual({ status: "pending" });
    expect((await claim("a".repeat(64))).body).toEqual({ status: "pending" });
    expect((await claim(SECRET, "photopiper-mac")).body).toEqual({ status: "pending" });
    expect((await claim(SECRET, "no-such-product")).body).toEqual({ status: "pending" });
  });

  test("short secret -> 422", async () => {
    const r = await claim("short");
    expect(r.status).toBe(422);
  });

  test("after the claim window the app is told to use the email", async () => {
    lineItemsBySession = { cs_claim3: ["prod_win"] };
    await webhook(checkoutCompleted("cs_claim3", { client_reference_id: REF }));
    const [row] = await sql`select claim_expires_at from licenses where stripe_checkout_session_id = 'cs_claim3'`;
    const minutes = (row!.claim_expires_at.getTime() - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(59);
    expect(minutes).toBeLessThan(61);

    await sql`update licenses set claim_expires_at = now() - interval '1 minute' where stripe_checkout_session_id = 'cs_claim3'`;
    expect((await claim(SECRET)).body).toEqual({ status: "expired" });
  });

  test("a refunded purchase cannot be claimed", async () => {
    lineItemsBySession = { cs_claim4: ["prod_win"] };
    await webhook(checkoutCompleted("cs_claim4", { client_reference_id: REF }));
    await webhook({
      id: "evt_r", object: "event", type: "charge.refunded",
      data: { object: { id: "ch_9", object: "charge", refunded: true, payment_intent: "pi_cs_claim4" } },
    });
    expect((await claim(SECRET)).body).toEqual({ status: "revoked" });
  });

  test("a webhook retry keeps the claim working and does not change the key", async () => {
    lineItemsBySession = { cs_claim5: ["prod_win"] };
    await webhook(checkoutCompleted("cs_claim5", { client_reference_id: REF }));
    const first = (await claim(SECRET)).body.license_key;
    await webhook(checkoutCompleted("cs_claim5", { client_reference_id: REF }));
    expect((await claim(SECRET)).body.license_key).toBe(first);
    expect(await count("licenses where stripe_checkout_session_id = 'cs_claim5'")).toBe(1);
  });

  test("a client_reference_id that is not ours is ignored; the key is still issued and emailed", async () => {
    lineItemsBySession = { cs_claim6: ["prod_win"] };
    expect(await webhook(checkoutCompleted("cs_claim6", { client_reference_id: "user_42" }))).toBe(200);
    const [row] = await sql`select claim_ref, claim_expires_at from licenses where stripe_checkout_session_id = 'cs_claim6'`;
    expect(row).toMatchObject({ claim_ref: null, claim_expires_at: null });
    expect(sent.length).toBe(1);
  });
});

describe("key recovery", () => {
  test("known email gets its keys; unknown email gets the same 200 and no mail", async () => {
    const ok = await form("/p/photopiper-windows/recover", { email: "OLD@example.com" });
    expect(ok.status).toBe(200);
    await until("the recovery mail", () => sent.length === 1);
    expect(sent[0]!.to).toBe("old@example.com");
    expect(sent[0]!.text).toContain(LS_KEY);
    expect(sent[0]!.html).toContain(LS_KEY);

    const unknown = await form("/p/photopiper-windows/recover", { email: "nobody@example.com" });
    expect(unknown.status).toBe(200);
    expect(unknown.body).toEqual(ok.body);
    await Bun.sleep(100);
    expect(sent.length).toBe(1);
  });

  const recover = () => form("/p/photopiper-windows/recover", { email: "old@example.com" });

  test("the answer does not wait for the mail provider (its delay would reveal a customer)", async () => {
    let open = () => {};
    mailGate = new Promise<void>((resolve) => (open = resolve));
    const pending = recover();
    const first = await Promise.race([pending, Bun.sleep(1000).then(() => "still waiting for the mail")]);
    open();
    await pending;
    await until("the recovery mail", () => sent.length === 1);
    expect(first).toEqual({ status: 200, body: { ok: true } });
  });

  test("repeated requests send one mail until the cooldown is over", async () => {
    await Promise.all(Array.from({ length: 10 }, recover));
    await until("the recovery mail", () => sent.length > 0);
    await Bun.sleep(100);
    expect(sent.length).toBe(1);

    await sql`update recovery_emails set sent_at = now() - interval '16 minutes'`;
    await recover();
    await until("a second recovery mail", () => sent.length === 2);
  });

  test("mail provider down -> the same 200, and the customer can try again right away", async () => {
    mailShouldFail = true;
    expect(await recover()).toEqual({ status: 200, body: { ok: true } });
    await until("the failed attempt", () => mailAttempts === 1);
    await until("the cooldown to be lifted", async () => (await count("recovery_emails")) === 0);

    mailShouldFail = false;
    await recover();
    await until("the recovery mail", () => sent.length === 1);
  });
});

describe("rate limits", () => {
  type Options = NonNullable<Parameters<typeof createApp>[0]["rateLimit"]>;
  // A new service per test, so every test starts with empty counters.
  const service = (rateLimit?: Options) =>
    createApp({ sql, stripe, stripeWebhookSecret: WEBHOOK_SECRET, sendEmail, rateLimit });
  type Service = ReturnType<typeof service>;

  /** Sends n requests and returns how many were refused with 429. */
  async function refused(s: Service, n: number, headers: (i: number) => Record<string, string>, path = "/p/nope/buy", method = "GET") {
    const all = await Promise.all(Array.from({ length: n }, (_, i) => s.request(path, { method, headers: headers(i) })));
    return all.filter((r) => r.status === 429).length;
  }
  const from = (ip: string) => () => ({ "x-forwarded-for": ip });

  afterEach(() => {
    setSystemTime();
  });

  test("a client gets 120 requests a minute; other clients are not affected", async () => {
    const s = service();
    expect(await refused(s, 125, from("203.0.113.1"))).toBe(5);
    expect(await refused(s, 1, from("203.0.113.2"))).toBe(0);
  });

  test("a refused request says when to come back, and works again after that", async () => {
    setSystemTime(new Date("2027-01-01T00:00:00Z"));
    const s = service();
    await refused(s, 120, from("203.0.113.1"));
    setSystemTime(new Date("2027-01-01T00:00:20Z"));
    const res = await s.request("/p/nope/buy", { headers: from("203.0.113.1")() });
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("40");
    expect(await res.json()).toEqual({ error: "too many requests" });

    setSystemTime(new Date("2027-01-01T00:01:00Z"));
    expect(await refused(s, 1, from("203.0.113.1"))).toBe(0);
  });

  test("in 10 minutes a client gets 10 recovery requests", async () => {
    const s = service();
    expect(await refused(s, 12, from("203.0.113.1"), "/p/photopiper-windows/recover", "POST")).toBe(2);
    expect(await refused(s, 1, from("203.0.113.1"))).toBe(0); // the app itself keeps working
  });

  test("addresses a client puts into X-Forwarded-For itself do not help it", async () => {
    // The proxy appends the address it really saw, so only the last one counts.
    expect(await refused(service(), 125, (i) => ({ "x-forwarded-for": `198.51.100.${i}, 203.0.113.1` }))).toBe(5);
  });

  test("an IPv6 network (/64) counts as one client", async () => {
    const s = service();
    expect(await refused(s, 125, (i) => ({ "x-forwarded-for": `2001:db8:1:2::${i.toString(16)}` }))).toBe(5);
    expect(await refused(s, 1, from("2001:db8:1:3::1"))).toBe(0);
  });

  test("clientOf gives what a client is counted under, for limits of your own", async () => {
    const probe = new Hono().get("/", (c) => c.json({ client: clientOf(c) }));
    const ask = async (ip: string) =>
      ((await (await probe.request("/", { headers: { "x-forwarded-for": ip } })).json()) as { client: string | null }).client;
    expect(await ask("203.0.113.1")).toBe("203.0.113.1");
    expect(await ask("2001:db8:1:2::5")).toBe("2001:db8:1:2::/64");
    expect(await ask("172.18.0.1")).toBeNull(); // a proxy hiding the client
  });

  test("Stripe webhooks and the health check are never limited", async () => {
    const s = service();
    expect(await refused(s, 150, from("203.0.113.1"), "/webhooks/stripe", "POST")).toBe(0);
    expect(await refused(s, 150, from("203.0.113.1"), "/healthz")).toBe(0);
  });

  test("the client address can come from another header", async () => {
    const s = service({ clientIpHeader: "CF-Connecting-IP" });
    const viaCloudflare = (i: number) => ({ "cf-connecting-ip": `198.51.100.${i}`, "x-forwarded-for": "203.0.113.1" });
    expect(await refused(s, 125, viaCloudflare)).toBe(0);
    expect(await refused(s, 125, () => viaCloudflare(1))).toBeGreaterThan(0);
  });

  test("without the header, a public peer address is limited", async () => {
    expect(await refused(service({ peerAddress: () => "::ffff:203.0.113.1" }), 125, () => ({}))).toBe(5);
  });

  test("without the header, a private peer is a proxy hiding everyone: nobody is locked out", async () => {
    for (const peer of ["127.0.0.1", "::1", "::ffff:172.18.0.1", "10.0.0.5", "192.168.1.1", "fd00::1"]) {
      expect(await refused(service({ peerAddress: () => peer }), 125, () => ({}))).toBe(0);
    }
  });

  test("a private address in the header means the proxy cannot see the client either: not limited", async () => {
    expect(await refused(service(), 125, from("172.18.0.1"))).toBe(0);
  });
});

describe("sender address per product", () => {
  const MAC_FROM = "PhotoPiper Mac <keys@mac.example.com>";
  beforeEach(async () => {
    await sql`update products set mail_from = ${MAC_FROM} where slug = 'photopiper-mac'`;
  });

  test("each purchase email comes from its own product's address", async () => {
    lineItemsBySession = { cs_both: ["prod_win", "prod_mac"] };
    expect(await webhook(checkoutCompleted("cs_both"))).toBe(200);
    const senders = Object.fromEntries(sent.map((m) => [m.subject, m.from]));
    expect(senders).toEqual({
      "Your PhotoPiper for Mac license key": MAC_FROM,
      "Your PhotoPiper for Windows license key": undefined, // not set: the mailer uses MAIL_FROM
    });
  });

  test("the recovery email comes from the product's address", async () => {
    await sql`insert into licenses (product_id, key, customer_email, source) values (2, 'mac-key', 'mac@example.com', 'manual')`;
    await form("/p/photopiper-mac/recover", { email: "mac@example.com" });
    await until("the recovery mail", () => sent.length === 1);
    expect(sent[0]!.from).toBe(MAC_FROM);
  });

  test("schema.sql adds the setting to a database created before it existed", async () => {
    await sql`alter table products drop column mail_from`;
    await sql.unsafe(await Bun.file(new URL("../schema.sql", import.meta.url)).text());
    const rows = await sql`select slug, mail_from from products order by id`;
    expect(rows.map((r) => r.mail_from)).toEqual([null, null]); // products kept, column back
  });
});

describe("lemon squeezy import", () => {
  const keysPage = {
    data: [
      { id: "777", attributes: { product_id: 1055174, order_id: 42, user_name: "Ann", user_email: "ann@example.com", key: "aaaaaaaa-1111-4222-8333-444444444444", activation_limit: 3, disabled: false, expires_at: null, created_at: "2026-05-01T10:00:00.000000Z", test_mode: false } },
      { id: "778", attributes: { product_id: 1055174, order_id: 43, user_name: null, user_email: "bob@example.com", key: "bbbbbbbb-1111-4222-8333-444444444444", activation_limit: null, disabled: true, expires_at: null, created_at: "2026-06-01T10:00:00.000000Z", test_mode: false } },
      { id: "779", attributes: { product_id: 999999, order_id: 44, user_name: "X", user_email: "x@example.com", key: "cccccccc-1111-4222-8333-444444444444", activation_limit: 1, disabled: false, expires_at: null, created_at: "2026-06-02T10:00:00.000000Z", test_mode: false } },
      { id: "780", attributes: { product_id: 1055174, order_id: 45, user_name: "T", user_email: "t@example.com", key: "dddddddd-1111-4222-8333-444444444444", activation_limit: 1, disabled: false, expires_at: null, created_at: "2026-06-03T10:00:00.000000Z", test_mode: true } },
    ],
    links: { next: null },
  };
  const instancesPage = {
    data: [
      { id: "1", attributes: { license_key_id: 777, identifier: "11111111-aaaa-4bbb-8ccc-dddddddddddd", name: "pc-ann", created_at: "2026-05-02T10:00:00.000000Z" } },
      { id: "2", attributes: { license_key_id: 779, identifier: "22222222-aaaa-4bbb-8ccc-dddddddddddd", name: "pc-x", created_at: "2026-06-03T10:00:00.000000Z" } },
    ],
    links: { next: null },
  };
  const fakeFetch = (async (input: any) => {
    const page = String(input).includes("license-key-instances") ? instancesPage : keysPage;
    return new Response(JSON.stringify(page), { status: 200 });
  }) as unknown as typeof fetch;
  const run = (dryRun = false) =>
    importFromLemonSqueezy({ sql, apiKey: "k", fetchImpl: fakeFetch, dryRun, log: () => {} });

  test("dry run writes nothing", async () => {
    const r = await run(true);
    expect(r.licenses).toBe(2);
    expect(await count("licenses")).toBe(1); // only the fixture row
  });

  test("imports keys + activations, skips test and foreign-product keys, is idempotent", async () => {
    const r = await run();
    expect(r).toEqual({ licenses: 2, activations: 1, skippedUnknownProduct: 1, skippedTest: 1, skippedOrphanInstances: 1, skippedDeactivated: 0 });
    await run(); // second run must not duplicate or fail
    expect(await count("licenses where ls_license_key_id in (777, 778)")).toBe(2);

    // An imported customer's installed app keeps working with what it has on disk.
    const v = await form(`${WIN}/validate`, {
      license_key: "AAAAAAAA-1111-4222-8333-444444444444",
      instance_id: "11111111-aaaa-4bbb-8ccc-dddddddddddd",
    });
    expect(v.body.valid).toBe(true);
    expect(v.body.license_key.activation_limit).toBe(3);

    // A key disabled on Lemon Squeezy stays disabled.
    const d = await form(`${WIN}/validate`, { license_key: "bbbbbbbb-1111-4222-8333-444444444444" });
    expect(d.body.valid).toBe(false);
  });

  test("a re-run does not bring back a computer that was deactivated here", async () => {
    const ann = { license_key: "AAAAAAAA-1111-4222-8333-444444444444", instance_id: "11111111-aaaa-4bbb-8ccc-dddddddddddd" };
    await run();
    expect((await form(`${WIN}/deactivate`, ann)).body.deactivated).toBe(true);

    const r = await run(); // Lemon Squeezy still lists the activation
    expect(r).toMatchObject({ activations: 0, skippedDeactivated: 1 });
    const v = await form(`${WIN}/validate`, { license_key: ann.license_key });
    expect(v.body.license_key.activation_usage).toBe(0);

    // The same computer can still be activated again, and that survives a re-run.
    expect((await form(`${WIN}/activate`, { license_key: ann.license_key, instance_name: "pc-ann" })).body.activated).toBe(true);
    await run();
    expect((await form(`${WIN}/validate`, { license_key: ann.license_key })).body.license_key.activation_usage).toBe(1);
  });

  test("a re-run does not re-enable a key that was disabled here (e.g. refunded)", async () => {
    await run();
    await sql`update licenses set status = 'disabled', disabled_reason = 'manual' where ls_license_key_id = 777`;
    await run();
    const [row] = await sql`select status, disabled_reason from licenses where ls_license_key_id = 777`;
    expect(row).toMatchObject({ status: "disabled", disabled_reason: "manual" });
  });
});
