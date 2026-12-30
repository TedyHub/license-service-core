/**
 * Copies license keys and their activations from Lemon Squeezy into this
 * service's database. Safe to re-run: everything is an upsert, so run it once
 * now, again right before the app update ships, and again after the checkout
 * is switched to Stripe (to pick up the last Lemon Squeezy sales).
 *
 *   LS_API_KEY=... DATABASE_URL=... bun scripts/import-lemonsqueezy.ts --dry-run
 *   LS_API_KEY=... DATABASE_URL=... bun scripts/import-lemonsqueezy.ts
 *
 * Only keys whose Lemon Squeezy product id matches a row in `products`
 * (products.ls_product_id) are imported; everything else is reported and
 * skipped. Test-mode keys are skipped unless --include-test is passed.
 *
 * Field names follow the Lemon Squeezy API reference for the "License Key"
 * and "License Key Instance" objects. This script has NOT been run against a
 * live store: do the --dry-run first and check the printed sample.
 */
import postgres from "postgres";
import type { Sql } from "postgres";

const API = "https://api.lemonsqueezy.com/v1";

interface LsLicenseKey {
  id: string;
  attributes: {
    product_id: number;
    order_id: number;
    user_name: string | null;
    user_email: string;
    key: string;
    activation_limit: number | null;
    disabled: boolean | number;
    expires_at: string | null;
    created_at: string;
    test_mode?: boolean;
  };
}

interface LsInstance {
  id: string;
  attributes: {
    license_key_id: number;
    identifier: string; // the instance_id installed apps have on disk
    name: string;
    created_at: string;
  };
}

export interface ImportOptions {
  sql: Sql;
  apiKey: string;
  dryRun?: boolean;
  includeTest?: boolean;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
}

export interface ImportResult {
  licenses: number;
  activations: number;
  skippedUnknownProduct: number;
  skippedTest: number;
  skippedOrphanInstances: number;
  /** Deactivated in this service since an earlier run. */
  skippedDeactivated: number;
}

async function fetchAll<T>(path: string, apiKey: string, fetchImpl: typeof fetch): Promise<T[]> {
  const out: T[] = [];
  let url: string | null = `${API}/${path}?page[size]=100`;
  while (url) {
    const res: Response = await fetchImpl(url, {
      headers: { accept: "application/vnd.api+json", authorization: `Bearer ${apiKey}` },
    });
    if (res.status === 429) {
      await new Promise((r) => setTimeout(r, 5_000)); // rate limited: wait and retry the same page
      continue;
    }
    if (!res.ok) throw new Error(`Lemon Squeezy API ${res.status} for ${url}: ${await res.text()}`);
    const page = (await res.json()) as { data: T[]; links?: { next?: string | null } };
    out.push(...page.data);
    url = page.links?.next ?? null;
  }
  return out;
}

export async function importFromLemonSqueezy(opts: ImportOptions): Promise<ImportResult> {
  const { sql, apiKey, dryRun = false, includeTest = false } = opts;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const log = opts.log ?? console.log;
  const result: ImportResult = {
    licenses: 0,
    activations: 0,
    skippedUnknownProduct: 0,
    skippedTest: 0,
    skippedOrphanInstances: 0,
    skippedDeactivated: 0,
  };

  const products = await sql<{ id: number; ls_product_id: string }[]>`
    select id, ls_product_id from products where ls_product_id is not null`;
  const productByLsId = new Map(products.map((p) => [Number(p.ls_product_id), p.id]));
  if (productByLsId.size === 0) throw new Error("no products with ls_product_id; insert them first");

  const keys = await fetchAll<LsLicenseKey>("license-keys", apiKey, fetchImpl);
  const instances = await fetchAll<LsInstance>("license-key-instances", apiKey, fetchImpl);
  log(`fetched ${keys.length} license keys, ${instances.length} instances`);
  if (dryRun && keys[0]) log(`sample key record:\n${JSON.stringify(keys[0], null, 2)}`);
  if (dryRun && instances[0]) log(`sample instance record:\n${JSON.stringify(instances[0], null, 2)}`);

  const unknownProducts = new Map<number, number>();
  const importedLsKeyIds = new Set<number>();

  await sql.begin(async (tx) => {
    for (const k of keys) {
      const a = k.attributes;
      if (a.test_mode && !includeTest) {
        result.skippedTest++;
        continue;
      }
      const productId = productByLsId.get(a.product_id);
      if (productId === undefined) {
        result.skippedUnknownProduct++;
        unknownProducts.set(a.product_id, (unknownProducts.get(a.product_id) ?? 0) + 1);
        continue;
      }
      const disabled = Boolean(a.disabled);
      importedLsKeyIds.add(Number(k.id));
      result.licenses++;
      if (dryRun) continue;
      // A re-run refreshes limit/expiry/owner and picks up keys disabled on
      // Lemon Squeezy since the last run. It never re-enables a key that was
      // disabled here.
      await tx`
        insert into licenses
          (product_id, key, status, activation_limit, expires_at, customer_email, customer_name,
           source, ls_license_key_id, ls_order_id, disabled_reason, disabled_at, created_at)
        values
          (${productId}, ${a.key}, ${disabled ? "disabled" : "active"}, ${a.activation_limit},
           ${a.expires_at}, ${a.user_email}, ${a.user_name}, 'lemonsqueezy', ${Number(k.id)},
           ${a.order_id}, ${disabled ? "ls_disabled" : null}, ${disabled ? tx`now()` : null},
           ${a.created_at})
        on conflict (ls_license_key_id) do update set
          activation_limit = excluded.activation_limit,
          expires_at       = excluded.expires_at,
          customer_email   = excluded.customer_email,
          customer_name    = excluded.customer_name,
          status           = case when excluded.status = 'disabled' then 'disabled' else licenses.status end,
          disabled_reason  = coalesce(licenses.disabled_reason, excluded.disabled_reason),
          disabled_at      = coalesce(licenses.disabled_at, excluded.disabled_at)`;
    }

    const removed = new Set((await tx<{ id: string }[]>`select id from removed_activations`).map((r) => r.id));
    for (const i of instances) {
      const a = i.attributes;
      if (!importedLsKeyIds.has(a.license_key_id)) {
        result.skippedOrphanInstances++;
        continue;
      }
      if (removed.has(a.identifier)) {
        result.skippedDeactivated++;
        continue;
      }
      result.activations++;
      if (dryRun) continue;
      await tx`
        insert into activations (id, license_id, name, created_at)
        select ${a.identifier}, l.id, ${a.name}, ${a.created_at}
        from licenses l where l.ls_license_key_id = ${a.license_key_id}
        on conflict (id) do nothing`;
    }
  });

  for (const [lsProductId, n] of unknownProducts) {
    log(`skipped ${n} keys of Lemon Squeezy product ${lsProductId} (no matching products.ls_product_id)`);
  }
  if (result.skippedDeactivated > 0) {
    log(`skipped ${result.skippedDeactivated} activations that were deactivated in this service`);
  }
  log(`${dryRun ? "[dry run] would import" : "imported"} ${result.licenses} licenses, ${result.activations} activations`);
  return result;
}

/** The command line: `bun scripts/import-lemonsqueezy.ts [--dry-run] [--include-test]`. */
export async function main(argv: string[] = process.argv, env: Record<string, string | undefined> = process.env): Promise<void> {
  const apiKey = env.LS_API_KEY;
  const databaseUrl = env.DATABASE_URL;
  if (!apiKey || !databaseUrl) {
    console.error("LS_API_KEY and DATABASE_URL are required");
    process.exit(1);
  }
  const sql = postgres(databaseUrl);
  try {
    await importFromLemonSqueezy({
      sql,
      apiKey,
      dryRun: argv.includes("--dry-run"),
      includeTest: argv.includes("--include-test"),
    });
  } finally {
    await sql.end();
  }
}

if (import.meta.main) await main();
