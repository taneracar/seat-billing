import { createApi } from "../server/app.ts";
import { setTransport } from "../ui/api.ts";
import { loadSqlite } from "./sqlite.ts";

/**
 * The public demo is a static site: the same Hono API, billing code and Stripe simulator the server
 * runs, but inside the page. Each visitor gets their own workspace and there is no server to share
 * or lose state. This suits a demo only; real billing has to run on a server.
 */
export async function startDemo() {
  await loadSqlite();
  const server = createApi();
  setTransport((path, init) => server.request(path, init));
  // State starts fresh on every load, so a checkout session left in the URL no longer exists.
  if (location.search) history.replaceState(null, "", "/");
}
