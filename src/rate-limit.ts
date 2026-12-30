import type { Context, MiddlewareHandler } from "hono";
import { BlockList, isIP } from "node:net";

export interface RateLimitOptions {
  /**
   * Header in which the reverse proxy passes the client's address. If it holds
   * a list, the last entry counts: that one was added by the proxy, the ones
   * before it can be made up by the client. Default: X-Forwarded-For.
   */
  clientIpHeader?: string;
  /** Address of the TCP peer, used when a request does not have the header. */
  peerAddress?: (c: Context) => string | undefined;
}

interface Rule {
  requests: number;
  minutes: number;
}

/**
 * Generous on purpose: a whole office can share one address, and an app that
 * is refused here may tell a paying customer that the license is invalid.
 */
const DEFAULT_RULE: Rule = { requests: 120, minutes: 1 };
/** A request here can send a mail: fewer are allowed. */
const RECOVER_RULE: Rule = { requests: 10, minutes: 10 };

/** Stripe sends bursts from few addresses; the health check must always answer. */
const UNLIMITED = new Set(["/webhooks/stripe", "/healthz"]);

const PRIVATE = new BlockList();
PRIVATE.addSubnet("10.0.0.0", 8, "ipv4");
PRIVATE.addSubnet("127.0.0.0", 8, "ipv4");
PRIVATE.addSubnet("169.254.0.0", 16, "ipv4");
PRIVATE.addSubnet("172.16.0.0", 12, "ipv4");
PRIVATE.addSubnet("192.168.0.0", 16, "ipv4");
PRIVATE.addAddress("::1", "ipv6");
PRIVATE.addSubnet("fc00::", 7, "ipv6");
PRIVATE.addSubnet("fe80::", 10, "ipv6");

/**
 * Limits requests per client. Counters are kept in memory: they start over on
 * a restart, and each instance of the service counts on its own.
 */
export function rateLimit(options: RateLimitOptions = {}): MiddlewareHandler {
  const header = options.clientIpHeader || "x-forwarded-for";
  const general = counter(DEFAULT_RULE);
  const recover = counter(RECOVER_RULE);
  let warned = false;

  return async (c, next) => {
    const path = c.req.path;
    if (UNLIMITED.has(path)) return next();

    const client = clientAddress(c, header, options.peerAddress);
    if (!client) {
      if (!warned) {
        warned = true;
        console.warn(`[rate-limit] off for requests without a public client address (looked in the "${header}" header)`);
      }
      return next();
    }

    const hit = path.endsWith("/recover") ? recover : general;
    const retryAfter = hit(client);
    if (retryAfter === null) return next();
    c.header("Retry-After", String(retryAfter));
    return c.json({ error: "too many requests" }, 429);
  };
}

/** Counts a request; returns null if it is allowed, else the seconds to wait. */
export function counter(rule: Rule): (client: string) => number | null {
  const counts = new Map<string, number>();
  let resetAt = 0;
  return (client) => {
    const now = Date.now();
    if (now >= resetAt) {
      counts.clear(); // also keeps the map from growing forever
      resetAt = now + rule.minutes * 60_000;
    }
    const n = (counts.get(client) ?? 0) + 1;
    counts.set(client, n);
    return n > rule.requests ? Math.ceil((resetAt - now) / 1000) : null;
  };
}

/**
 * What a client is counted under (an IPv4 address, or the /64 of an IPv6 one),
 * or null when no public address is known. For limits of your own, together
 * with `counter`.
 */
export function clientOf(c: Context, options: RateLimitOptions = {}): string | null {
  return clientAddress(c, options.clientIpHeader || "x-forwarded-for", options.peerAddress);
}

function clientAddress(c: Context, header: string, peerAddress: RateLimitOptions["peerAddress"]): string | null {
  const ip = normalize(c.req.header(header)?.split(",").at(-1)) ?? normalize(peerAddress?.(c));
  // A private address is a proxy (or Docker) that hides the real client. Counting
  // it would put all customers into one bucket and lock them out together.
  if (!ip || PRIVATE.check(ip, isIP(ip) === 6 ? "ipv6" : "ipv4")) return null;
  return clientKey(ip);
}

/** A valid address with IPv4-mapped IPv6 (::ffff:1.2.3.4) unwrapped, or null. */
function normalize(address: string | undefined): string | null {
  const ip = (address ?? "").trim().replace(/^::ffff:(?=\d+\.)/i, "");
  return isIP(ip) ? ip : null;
}

/** One IPv6 customer gets a whole /64 and can use any address in it. */
function clientKey(ip: string): string {
  if (isIP(ip) === 4) return ip;
  const canonical = new URL(`http://[${ip.replace(/%.*$/, "")}]`).hostname.slice(1, -1);
  const [head = "", tail] = canonical.split("::");
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) {
    const end = tail ? tail.split(":") : [];
    while (groups.length + end.length < 8) groups.push("0");
    groups.push(...end);
  }
  return `${groups.slice(0, 4).join(":")}::/64`;
}
