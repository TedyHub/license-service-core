-- License service schema. Works on Postgres 13+ (tested on 16 and 18; nothing 18-specific).

create table if not exists products (
  id                integer generated always as identity primary key,
  slug              text not null unique,   -- used in the URL: /p/<slug>/v1/licenses/...
  name              text not null,
  activation_limit  integer check (activation_limit is null or activation_limit > 0), -- default for NEW keys; null = unlimited
  ls_product_id     bigint unique,          -- Lemon Squeezy product id, used by the import
  stripe_product_id text unique,            -- prod_..., used by the Stripe webhook
  stripe_payment_link_url text,             -- https://buy.stripe.com/..., target of GET /p/<slug>/buy
  mail_from         text                    -- sender of this product's mail, 'Name <address>'; null = MAIL_FROM
);
-- for databases created before the column existed
alter table products add column if not exists mail_from text;

create table if not exists licenses (
  id                uuid primary key default gen_random_uuid(),
  product_id        integer not null references products(id),
  key               text not null,          -- stored exactly as issued; matched case-insensitively
  status            text not null default 'active' check (status in ('active', 'disabled')),
  activation_limit  integer check (activation_limit is null or activation_limit > 0),
  expires_at        timestamptz,            -- null for one-time purchases
  customer_email    text not null,
  customer_name     text,
  source            text not null check (source in ('lemonsqueezy', 'stripe', 'manual')),

  -- Lemon Squeezy provenance (imported keys)
  ls_license_key_id bigint unique,
  ls_order_id       bigint,

  -- Stripe provenance (new purchases)
  stripe_checkout_session_id text,
  stripe_payment_intent_id   text,

  -- In-app purchase hand-off: SHA-256 (hex) of a secret that only the app
  -- that started the checkout knows. The app presents the secret to
  -- /v1/purchases/claim and gets this key without the customer copying it.
  claim_ref         text,
  claim_expires_at  timestamptz,

  disabled_reason   text,                   -- 'refunded' | 'dispute_lost' | 'ls_disabled' | free text
  disabled_at       timestamptz,
  key_emailed_at    timestamptz,
  created_at        timestamptz not null default now(),

  -- one key per product per checkout; makes webhook retries idempotent
  unique (stripe_checkout_session_id, product_id)
);

-- The Windows app upper-cases keys before sending, Lemon Squeezy issues them
-- lower-case: uniqueness and lookup are both on lower(key).
create unique index if not exists licenses_key_lower_idx on licenses (lower(key));
create index if not exists licenses_email_idx on licenses (lower(customer_email));
create index if not exists licenses_payment_intent_idx on licenses (stripe_payment_intent_id);
create index if not exists licenses_claim_ref_idx on licenses (claim_ref) where claim_ref is not null;

create table if not exists activations (
  -- For imported activations this is the Lemon Squeezy instance id, unchanged:
  -- installed apps have it saved on disk and keep sending it.
  id                text primary key default gen_random_uuid()::text,
  license_id        uuid not null references licenses(id) on delete cascade,
  name              text not null,          -- instance_name sent by the app (machine id)
  created_at        timestamptz not null default now(),
  last_validated_at timestamptz
);
create index if not exists activations_license_idx on activations (license_id);

-- Activations removed through this service. Lemon Squeezy still lists the ones
-- that came from there, and a re-run of the import must not bring them back.
create table if not exists removed_activations (
  id          text primary key,
  removed_at  timestamptz not null default now()
);

-- Last "email me my key" mail per product and address, for the cooldown.
create table if not exists recovery_emails (
  product_id  integer not null references products(id) on delete cascade,
  email       text not null,           -- lower-case
  sent_at     timestamptz not null default now(),
  primary key (product_id, email)
);
