import { fileURLToPath } from "node:url";
import { getRequestListener } from "@hono/node-server";
import react from "@vitejs/plugin-react";
import { type Plugin } from "vite";
import { defineConfig } from "vitest/config";
import { createApi } from "./src/server/app.ts";

/** Mounts the Hono API inside the Vite dev server, so dev is one process on one port. */
function billingApi(): Plugin {
  return {
    name: "seat-billing-api",
    configureServer(server) {
      const listener = getRequestListener(createApi().fetch);
      server.middlewares.use((req, res, next) => {
        if (req.url?.startsWith("/api/")) void listener(req, res);
        else next();
      });
    },
  };
}

export default defineConfig(({ mode }) => ({
  plugins: [react(), billingApi()],
  // `--mode demo` builds the public demo: a static site with the API, SQLite (WebAssembly) and the
  // Stripe simulator in the page. See src/demo.
  ...(mode === "demo"
    ? {
        resolve: { alias: { "node:sqlite": fileURLToPath(new URL("./src/demo/sqlite.ts", import.meta.url)) } },
        build: { outDir: "dist-demo" },
      }
    : {}),
  server: { port: 5213, strictPort: true },
  test: {
    environment: "node",
    include: ["src/**/*.test.{ts,tsx}"],
    setupFiles: ["src/test/setup.ts"],
  },
}));
