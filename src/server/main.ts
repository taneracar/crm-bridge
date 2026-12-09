// Production-style entry: serves the built UI from dist/ and the API on one port.
// Run `npm run build` first, then `npm start`.
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { createApi } from "./app.ts";

const port = Number(process.env.PORT ?? 8787);
const app = new Hono();
app.route("/", createApi());
app.use("/*", serveStatic({ root: "./dist" }));
app.get("/*", serveStatic({ path: "./dist/index.html" }));

serve({ fetch: app.fetch, port }, (info) => {
  console.log(`crm-bridge on http://localhost:${info.port} (fake PMS + fake CRM, in-memory)`);
});
