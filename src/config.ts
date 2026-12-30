import postgres from "postgres";
import Stripe from "stripe";
import type { Deps } from "./app";
import { createMailer } from "./email";

/**
 * What `createApp` needs, built from environment variables (see .env.example).
 * Throws when a required one is missing.
 */
export function depsFromEnv(env: Record<string, string | undefined> = process.env): Deps {
  const required = (name: string): string => {
    const value = env[name];
    if (!value) throw new Error(`missing env var ${name}`);
    return value;
  };

  return {
    sql: postgres(required("DATABASE_URL")),
    stripe: new Stripe(required("STRIPE_SECRET_KEY")),
    stripeWebhookSecret: required("STRIPE_WEBHOOK_SECRET"),
    sendEmail: createMailer(env),
    supportEmail: env.MAIL_REPLY_TO || undefined,
    salesEmail: env.NOTIFY_EMAIL || undefined,
    rateLimit: {
      clientIpHeader: env.CLIENT_IP_HEADER,
      // Bun passes its server as the second argument of fetch; Hono exposes it as c.env.
      peerAddress: (c) => (c.env as Bun.Server<unknown>).requestIP(c.req.raw)?.address,
    },
  };
}
