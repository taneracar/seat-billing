// Production-style entry: serves the built UI from dist/ and the API on one port.
// Simulator mode unless STRIPE_SECRET_KEY, STRIPE_PRICE_ID and STRIPE_WEBHOOK_SECRET are all set.
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { StripeProvider, stripeVerifier } from "../providers/stripeProvider.ts";
import { createApi, createCtx } from "./app.ts";

const port = Number(process.env.PORT ?? 8787);
const appUrl = process.env.APP_URL ?? `http://localhost:${port}`;
const { STRIPE_SECRET_KEY: key, STRIPE_PRICE_ID: price, STRIPE_WEBHOOK_SECRET: whsec, DB_PATH: dbPath } = process.env;
const real = key && price && whsec;

const app = new Hono();
app.route(
  "/",
  createApi(() =>
    real
      ? createCtx({ provider: new StripeProvider(key, price), verify: stripeVerifier(whsec), appUrl, ...(dbPath ? { dbPath } : {}) })
      : createCtx({ appUrl }),
  ),
);
app.use("/*", serveStatic({ root: "./dist" }));
app.get("/*", serveStatic({ path: "./dist/index.html" }));

serve({ fetch: app.fetch, port }, (info) => {
  console.log(`seat-billing on http://localhost:${info.port} (${real ? "Stripe API" : "offline Stripe simulator"})`);
});
