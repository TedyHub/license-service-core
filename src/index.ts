import postgres from "postgres";
import Stripe from "stripe";
import { createApp } from "./app";
import { createMailer } from "./email";

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`missing env var ${name}`);
  return value;
}

const sql = postgres(env("DATABASE_URL"));
const stripe = new Stripe(env("STRIPE_SECRET_KEY"));

const app = createApp({
  sql,
  stripe,
  stripeWebhookSecret: env("STRIPE_WEBHOOK_SECRET"),
  sendEmail: createMailer(process.env),
  supportEmail: process.env.MAIL_REPLY_TO || undefined,
  salesEmail: process.env.NOTIFY_EMAIL || undefined,
  rateLimit: {
    clientIpHeader: process.env.CLIENT_IP_HEADER,
    // Bun passes its server as the second argument of fetch; Hono exposes it as c.env.
    peerAddress: (c) => (c.env as Bun.Server<unknown>).requestIP(c.req.raw)?.address,
  },
});

// Bun picks this up as the HTTP server. On Node, use @hono/node-server (and
// its way to get the peer address above):
//   import { serve } from "@hono/node-server"; serve({ fetch: app.fetch, port });
export default {
  port: Number(process.env.PORT ?? 3000),
  fetch: app.fetch,
};
