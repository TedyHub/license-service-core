# license-service-core

Replaces the Lemon Squeezy License API for desktop apps sold through Stripe
(Managed Payments). Bun + Hono + Postgres.

- `POST /p/<product>/v1/licenses/activate | validate | deactivate` — same
  request fields, response fields and error strings as Lemon Squeezy, so an
  app only needs a new base URL.
- `POST /webhooks/stripe` — issues a key on a paid Checkout Session and emails
  it; disables the key on a full refund or a lost dispute.
- `GET /p/<product>/buy` — the buy URL for apps and the website; redirects
  to the product's Stripe Payment Link.
- `POST /p/<product>/v1/purchases/claim` — lets the app that started a
  purchase collect its key by itself (no copying from the email).
- `POST /p/<product>/recover` — "email me my key" (field: `email`); at most one
  mail per product and address every 15 minutes.
- `scripts/import-lemonsqueezy.ts` — copies existing keys and activations.

## Setup

```sh
bun install
psql "$DATABASE_URL" -f schema.sql
psql "$DATABASE_URL" -c "insert into products (slug, name, activation_limit, ls_product_id, stripe_product_id, stripe_payment_link_url, mail_from)
  values ('photopiper-windows', 'PhotoPiper for Windows', <limit>, <LS product id>, 'prod_...', 'https://buy.stripe.com/...', 'PhotoPiper <licenses@photopiper.app>')"
cp .env.example .env   # fill in
bun start
```

`slug` is what goes in the URL. `ls_product_id` is the numeric Lemon Squeezy
product id (the import matches on it). `activation_limit` is the default for
keys sold through Stripe; imported keys keep their own limit.
`stripe_payment_link_url` is where `/buy` redirects (leave null until the
Stripe checkout is ready; `/buy` then answers 404). `mail_from` is the sender of
this product's key emails; leave it null to use `MAIL_FROM`. Every sender domain
has to be verified in Resend, in the account `RESEND_API_KEY` belongs to.
Otherwise Resend refuses the mail and the customer gets no key until it is fixed.
`NOTIFY_EMAIL` (the owner) gets a mail for each sale, after the customer has got
the key. If that mail fails, it is only logged: the sale is in Stripe anyway.

Replies go to `MAIL_REPLY_TO`; without it they go to the sender address, which
needs a mailbox then. All products share one email design, in `src/key-email.ts`.

The service does not start without `RESEND_API_KEY` and `MAIL_FROM`. For local
development set `MAIL_DEV_LOG=1` instead: mail, including license keys, is then
printed to the log.

If `STRIPE_SECRET_KEY` is a restricted key, it needs read access to Checkout
Sessions, PaymentIntents and Charges. Before a key is emailed, the service asks
Stripe whether the payment was refunded in the meantime; if that call fails, the
webhook answers 500 and Stripe retries.

In Stripe, add a webhook endpoint `https://<host>/webhooks/stripe` with
`checkout.session.completed`, `checkout.session.async_payment_succeeded`,
`charge.refunded`, `charge.dispute.closed`. Sessions for products that are not
in the `products` table are ignored, so sharing the Stripe account with other
services is fine. Each one is logged as `[stripe] no key issued`. If the product
is one of yours, correct its `stripe_product_id` and resend the event from Stripe.

## Docker Compose

Runs the service and Postgres 18 together:

```sh
cp .env.example .env   # set POSTGRES_PASSWORD, the Stripe values and the mail settings
docker compose up -d --build
docker compose exec license-db psql -U licenses   # insert products, see Setup
docker compose exec app bun scripts/import-lemonsqueezy.ts --dry-run
```

`schema.sql` is applied on every `up`. The service listens on
`127.0.0.1:${PORT}` (from `compose.override.yaml`). Postgres is on a private
network that only the service and the migration can reach. Data is in
the `db-data` volume: `docker compose down` keeps it, `down -v` deletes it.
Changing `POSTGRES_PASSWORD` later does not change it in an existing volume.

## Deploying with Dokploy

1. Create a **Docker Compose** service (not Stack) from this repository, branch
   `main`, compose path `./compose.yaml`.
2. Environment: the values from `.env.example`. `DATABASE_URL`, `PORT` and
   `MAIL_DEV_LOG` are not needed.
3. Domain: service `app`, container port `3000`, HTTPS on. Do not add a domain
   or a port to `license-db`.
4. In the network settings of `license-db`, `migrate` and `backup`, detach
   `dokploy-network` if it is attached. Only `app` needs it.
5. After the deploy, check that the log of `backup` says `[backup] stored ...`
   and that the log of `app` does not contain `[rate-limit] off`.

## Backups (Cloudflare R2)

The `backup` service stores a dump of the database in R2 after every deploy and
then every 6 hours, and deletes its dumps after 30 days. The database holds
every customer's key, so set this up before the first sale:

1. Create a private R2 bucket.
2. Create an R2 API token with **Object Read & Write** for that bucket only, and
   put its values into the `R2_*` variables from `.env.example`.
3. In the bucket settings, add a **bucket lock rule** of 14 days. Without it,
   whoever takes over the server can delete the backups too. Keep it shorter
   than `BACKUP_KEEP_DAYS`.

If a backup fails, the service logs `[backup]` with the reason, tries again
every 5 minutes, and turns "unhealthy" once there is no recent backup. Nothing
sends an alert.

In the terminal of the `backup` container:

```sh
backup once              # back up now
backup list
backup restore <name>    # REPLACES the current data; stop the app first
```

A restore is all or nothing: if it fails, the database stays as it was. Deploy
again afterwards: it starts the app and applies `schema.sql`, in case the backup
is from before a schema change. Sales
made after the backup are not in it; resending their `checkout.session.completed`
events from Stripe issues and emails new keys.

## Cutover order

1. Deploy this service, insert products.
2. `bun import:ls --dry-run`, check the sample output, then `bun import:ls`.
3. Ship the app update pointing at `https://<host>/p/<slug>`.
4. Switch the buy link to Stripe Checkout.
5. Run `bun import:ls` again (picks up sales and activations made on Lemon
   Squeezy since step 2). Computers deactivated in this service stay
   deactivated. It is an upsert; run it as often as you like until
   Lemon Squeezy goes away on 2027-03-31.

## App change (PhotoPiper for Windows)

`src-tauri/src/license.rs`, `LicenseConfig::from_env`:

```rust
api_base: "https://<host>/p/photopiper-windows".to_string(),
```

The request paths (`/v1/licenses/...`), form fields and the parsed response
fields (`activated`, `valid`, `deactivated`, `instance.id`, `error`) are
unchanged. Do the hardening fixes in the same release (do not wipe the stored
key on a non-200 / unparseable answer; replace the hard-coded checkout URL).

## Buying from inside the app without copying a key

The email with the key is always sent. On top of that, the app that started
the purchase can pick the key up on its own:

1. On "Buy" the app creates a random secret (32 random bytes, hex), stores
   it, and opens `https://<host>/p/<slug>/buy?ref=<hex SHA-256 of the secret>`.
   Only the hash leaves the device.
2. `/buy` redirects to the Payment Link with `client_reference_id=<ref>`.
   Stripe hands it back in the `checkout.session.completed` webhook and the
   service stores it next to the new key.
3. The app polls `POST /p/<slug>/v1/purchases/claim` with
   `claim_secret=<the secret>` (about every 5 s while the License screen is
   open, give up after ~30 min, and try once on the next launches while a
   secret is still stored):

   | `status`  | meaning                          | app does                              |
   | --------- | -------------------------------- | ------------------------------------- |
   | `pending` | not paid yet / unknown secret    | keep waiting                          |
   | `ready`   | paid; `license_key` is included  | call `/v1/licenses/activate`, then delete the secret |
   | `expired` | more than 1 hour since purchase  | delete the secret, show the key form  |
   | `revoked` | refunded / disabled              | delete the secret                     |

`ready` can be fetched repeatedly inside the 1-hour window
(`CLAIM_WINDOW_MINUTES` in `src/app.ts`). Use a new secret for every click on "Buy".

If you create Checkout Sessions through the API instead of a Payment Link,
skip `/buy` and pass the same value as `client_reference_id` yourself.

## Rate limits

Per client address, answered with 429 and `Retry-After`:

| Requests                                 | Limit              |
| ---------------------------------------- | ------------------ |
| `POST /p/<product>/recover`              | 10 per 10 minutes  |
| `POST /webhooks/stripe`, `GET /healthz`  | none               |
| everything else, together                | 120 per minute     |

The address is the last entry of `X-Forwarded-For`, which Traefik and Caddy set
by default. nginx needs
`proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`. Behind
Cloudflare set `CLIENT_IP_HEADER=CF-Connecting-IP`; otherwise all customers that
come through the same Cloudflare server share one limit.

If the only address found is a private one (a proxy or Docker hiding the
client), the request is not limited, and the log says so once: counting it would
lock out all customers together. After deploying, check that the log does not
contain `[rate-limit] off`. Counters are in memory, so they start over on a
restart and are not shared between instances.

## Adding your own pages

The service can be a dependency of your own Bun project, for example to serve a
website from the same host:

```sh
bun add github:TedyHub/license-service-core#<commit>
```

```ts
import { Hono } from "hono";
import { createApp } from "license-service-core/src/app";
import { depsFromEnv } from "license-service-core/src/config";

const api = createApp(depsFromEnv());
const site = new Hono();
site.get("/", (c) => c.html("<h1>Hello</h1>"));
site.all("*", (c) => api.fetch(c.req.raw, c.env)); // everything else is the license service

export default { port: 3000, fetch: site.fetch };
```

Routes of your own are outside the service's rate limits and body size limit.
`rateLimit`, `counter` and `clientOf` in `src/rate-limit.ts` and `readParams` in
`src/app.ts` are exported for them. `schema.sql` and
`scripts/import-lemonsqueezy.ts` are in the package too.

## Differences from Lemon Squeezy (deliberate)

- A key only works on its own product's URL.
- Keys are matched case-insensitively.
- Activating the same `instance_name` twice returns the existing activation
  instead of using another slot.
- `meta` contains `product_id`, `product_name`, `order_id`, `customer_name`,
  `customer_email` only (no `store_id`, `variant_id`, ...). If the Mac app
  reads other fields, add them in `metaJson`.

## Tests

```sh
TEST_DATABASE_URL=postgres://user:pass@127.0.0.1:5432/lic_test bun test
```

The test database's `public` schema is dropped and recreated.

## Not done yet

- Someone can send a buyer a `/buy?ref=...` link with their own reference and
  collect the key if that person pays. The 1-hour claim window only limits this;
  closing it needs a confirmation step before the checkout.
- The Payment Link `client_reference_id` URL parameter has not been tried
  with Managed Payments switched on: make one test-mode purchase through
  `/buy?ref=...` and check the session in the Stripe dashboard.
- The app side of the hand-off (secret, polling, auto-activate) is not
  written; only the service side is.
- Line-item quantity > 1 still issues one key per product per checkout.
- Deleting a customer's data on a Stripe/Link data-deletion request.
- The import script and the Dockerfile have not been run against a live
  Lemon Squeezy store / built in CI. The import's field names follow the
  Lemon Squeezy API reference; the dry run prints a sample record to check.
- Lemon Squeezy response shapes were reproduced from its docs. Before
  shipping, diff one real response (`curl` the current validate endpoint with
  a real key) against this service's output.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). A contribution is accepted only under the
contributor agreement in that file.

## License

Copyright (C) 2026 Tedy Development.

This program is free software: you can redistribute it and/or modify it under
the terms of the GNU Affero General Public License, version 3, as published by
the Free Software Foundation. It comes without any warranty. The full text is
in [LICENSE](LICENSE).

If you run a changed version of this service for other people, the license
requires you to offer them the source of your version. Your apps talk to the
service over HTTP and are separate programs: the license covers the service,
not them.
