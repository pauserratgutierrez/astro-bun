// The server entrypoint: Astro bundles it into dist/server/entry.mjs, whose top-level code starts the server.
// ASTRO_BUN_AUTOSTART=disabled leaves the start to an app that imports `handler` into its own Bun.serve.
import { AsyncLocalStorage } from "node:async_hooks";
import type { Server } from "bun";
import { createApp } from "astro/app/entrypoint";
import { setGetEnv } from "astro/env/setup";
import config from "virtual:astro-bun:config";
import { forAstro, pathAndQuery } from "./request.js";
import { loadStatic } from "./static.js";

setGetEnv((key) => process.env[key]);

const autostart = process.env.ASTRO_BUN_AUTOSTART !== "disabled";
/** What a signal does: ends the process, until `start` has a server to stop. */
let stop: () => unknown = () => process.exit(0);
// Set before the app loads, which can take a while: a container's first process gets no signal it has no handler for.
if (autostart) {
  process.on("SIGTERM", () => stop());
  process.on("SIGINT", () => stop());
}
const app = createApp({ streaming: config.streaming });
// The destination the app configured (a JSON logger, for one), resolved before the first line.
await app.getLogger();
const logger = app.adapterLogger;
const domains = app.getAllowedDomains() ?? [];

/** The URL of the request a render is for, so a rejection it leaves unhandled names it, as in Astro's Node adapter. */
const rendering = new AsyncLocalStorage<string>();

// A rejection nothing handled is logged, not fatal, in an app's own Bun.serve too: one bad promise does not take every request down. Set before the page modules load, since one may leave a rejection as it does.
process.on("unhandledRejection", (reason) => {
  const url = rendering.getStore();
  // Outside a render it may be the app's start that failed: a process that then ends by itself exits 1, as with Astro's Node adapter.
  if (url === undefined) process.exitCode = 1;
  logger.error(
    `Unhandled rejection${url === undefined ? "" : ` while rendering ${url}`}\n${describe(reason)}`,
  );
});

// Every page module now rather than on its first request, and kept: no request waits for an import, which costs Bun a few µs even of a module already loaded, and none runs under a request's AsyncLocalStorage, whose store Bun can lose during a dynamic import (oven-sh/bun#32693). A page that fails to load is logged; its requests fail as they would have.
const { pageMap } = app.manifest;
if (config.preload && pageMap)
  await Promise.all(
    Array.from(pageMap, ([component, load]) =>
      load().then(
        (page) => pageMap.set(component, async () => page),
        (error) => logger.error(`Could not load a page\n${describe(error)}`),
      ),
    ),
  );
const statics = await loadStatic(app.manifest, config.staticMemoryBudget);
if (statics.unlisted > 0)
  logger.info(
    `Static files written after the build listed them, sent uncompressed: ${statics.unlisted}`,
  );
/** The static files' routes, for an app that runs its own `Bun.serve`. */
export const routes = statics.routes;

/** Background work a render hands over, such as a cache provider's write: a shutdown waits for it. */
const pending = new Set<Promise<unknown>>();

function waitUntil(promise: Promise<unknown>): void {
  pending.add(promise);
  promise.then(
    () => pending.delete(promise),
    (error) => {
      pending.delete(promise);
      logger.error(`Background work failed\n${describe(error)}`);
    },
  );
}

/** The prerendered 404 or 500 page Astro asks for, a locale's own among them, from the static files: Astro would otherwise fetch it over HTTP from the server itself. */
async function prerenderedErrorPage(url: string): Promise<Response> {
  const { pathname } = new URL(url);
  const file =
    statics.find(pathname) ??
    // The `preserve` format writes 404/index.astro to 404/index.html, and Astro asks for 404.html.
    statics.find(pathname.replace(/\.html$/, "/index.html"));
  const page = file?.(new Request(url)) ?? new Response();
  // The page without the caching of its own URL; Astro sets the status.
  for (const name of ["Cache-Control", "ETag", "Vary"])
    page.headers.delete(name);
  return page;
}

/** Answers what the static routes did not: a static file whose path came written another way, else Astro. */
export async function handler(
  request: Request,
  server: Server<unknown>,
): Promise<Response> {
  // Bun takes the target of a CONNECT for its URL, whatever Host says: `CONNECT http:evil.example/` would choose the origin, and a 200 would promise a tunnel. Node's server refuses it too.
  if (request.method === "CONNECT") return new Response(null, { status: 501 });
  if (request.method === "GET" || request.method === "HEAD") {
    const target = pathAndQuery(request.url);
    const query = target.indexOf("?");
    const file = statics.find(query === -1 ? target : target.slice(0, query));
    if (file !== undefined) return file(request);
  }
  const { request: astroRequest, clientAddress } = forAstro(
    request,
    server,
    domains,
  );
  try {
    let routeData = app.match(astroRequest, true);
    // A prerendered page or endpoint has its file; a lower-priority on-demand route may still answer this path. A configured redirect keeps its match.
    if (
      routeData?.prerender &&
      (routeData.type === "page" || routeData.type === "endpoint")
    )
      routeData = app.match(astroRequest);
    const response = await rendering.run(astroRequest.url, () =>
      app.render(astroRequest, {
        addCookieHeader: true,
        clientAddress,
        routeData,
        prerenderedErrorPageFetch: prerenderedErrorPage,
        waitUntil,
      }),
    );
    // An event stream may stay quiet longer than the idle timeout.
    if (response.headers.get("content-type")?.startsWith("text/event-stream"))
      server.timeout(request, 0);
    // The body goes to Bun untouched: reading `response.body` turns Astro's async iterable into a ReadableStream and costs a streamed page about 16% of its throughput (more with any wrapper).
    return response;
  } catch (error) {
    // A client that left is not an error.
    if (!request.signal.aborted)
      logger.error(`Could not render ${astroRequest.url}\n${describe(error)}`);
    return internalError();
  }
}

function internalError(): Response {
  return new Response("Internal Server Error", {
    status: 500,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}

/** An error with its stack, which Bun leaves empty in some of its own, such as a timeout's, or whatever else was thrown. */
function describe(error: unknown): string {
  return (error instanceof Error && error.stack) || String(error);
}

if (autostart) await start();

async function start(): Promise<void> {
  // An empty PORT counts as none, as in Astro's Node adapter: Bun would read it as 0, any free port.
  const port = process.env.PORT || config.port;
  const hostname = process.env.HOST ?? config.host;
  let server: Server<unknown>;
  try {
    server = Bun.serve({
      port,
      hostname,
      // Bun's development mode, which `bun --hot` and `bun --watch` turn on, answers errors with a page that shows source code.
      development: false,
      idleTimeout: config.idleTimeout,
      // Absent, Bun's own default.
      maxRequestBodySize: config.maxRequestBodySize,
      routes: statics.routes,
      fetch: handler,
      error(error) {
        logger.error(describe(error));
        return internalError();
      },
    });
  } catch (error) {
    logger.error(`Could not listen on ${hostname}:${port}\n${describe(error)}`);
    await closeLog(Bun.sleep(config.shutdownTimeout));
    process.exit(1);
  }
  logger.info(`Server listening on ${server.url}`);

  stop = async () => {
    // A second signal stops waiting, but not one that comes with the first: `bun run` passes on what its whole process group got.
    stop = () => {};
    setTimeout(() => (stop = () => process.exit(1)), 500);
    const deadline = Bun.sleep(config.shutdownTimeout).then(() =>
      server.stop(true),
    );
    // Closes idle connections at once and resolves when the responses in flight are done, or cut at the deadline.
    await server.stop();
    await Promise.race([Promise.allSettled(pending), deadline]);
    await closeLog(deadline);
    process.exit(0);
  };
}

/** Closes the log destination the app configured and waits, until the deadline, for what it still sends: Astro's `logger.close()` drops the promise. */
async function closeLog(deadline: Promise<unknown>): Promise<void> {
  try {
    await Promise.race([logger.options.destination.close?.(), deadline]);
  } catch {
    // The process ends all the same.
  }
}
