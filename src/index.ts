import { createApp } from "./app";
import { depsFromEnv } from "./config";

const app = createApp(depsFromEnv());

// Bun picks this up as the HTTP server. On Node, use @hono/node-server (and
// its way to get the peer address in src/config.ts):
//   import { serve } from "@hono/node-server"; serve({ fetch: app.fetch, port });
export default {
  port: Number(process.env.PORT ?? 3000),
  fetch: app.fetch,
};
