# astro-bun

An [Astro](https://astro.build) adapter that serves on-demand rendered pages with [Bun](https://bun.com)'s native HTTP server, `Bun.serve`, and the static files beside them from memory, precompressed.

> **Status:** early (0.x): an option may change between minor versions. How it works: [docs/design.md](./docs/design.md).

## Install

```sh
bun add @pauserratgutierrez/astro-bun
```

```js
// astro.config.mjs
import bun from "@pauserratgutierrez/astro-bun";
import { defineConfig } from "astro/config";

export default defineConfig({
  output: "server",
  adapter: bun(),
});
```

Build with the Astro CLI as usual, on Node (which Astro supports) or Bun, then run the server on Bun:

```sh
astro build
bun --no-env-file ./dist/server/entry.mjs
```

The server listens on `HOST` and `PORT`, or on Astro's `server.host` and `server.port` (`localhost:4321`). `--no-env-file` keeps Bun from loading the `.env` files of the working directory, which it does on its own. `astro preview` runs the same server on Bun, even when the Astro CLI runs on Node. Astro's `server.headers` and `--open` have no effect on it.

## What it does

- **Every Astro feature.** Routing, middleware, actions, server islands, sessions, i18n, redirects, rewrites, cookies, CSP, and `src/fetch.ts` run inside Astro's `app.render()`: the adapter hands it each request and sends back its `Response`, with no `node:http` layer.
- **Static files from memory.** At build time every client file is hashed, and text files get Brotli and gzip copies at their highest levels. The server sends the smallest copy each client accepts, with ETags and 304s, `immutable` caching for `/_astro/`, and HEAD. The smallest files are kept in memory (64 MiB by default); the rest, and what no page loads whole (video, audio, PDFs, archives), are read from disk, with byte ranges for players and downloads. Prerendered pages answer at their clean URLs, following `base`, `trailingSlash`, and `build.format`. Files the app's other integrations write after the build (a sitemap, a search index, icons) are listed and compressed too. A symbolic link to a file, added to `dist/client` after the build, is not served; the build turns the ones in `public/` into files.
- **Secure defaults.** The request URL is kept only for a `Host` listed in `security.allowedDomains`, as in Astro's Node adapter; `X-Forwarded-For` is trusted only behind such a host. No request path reaches the filesystem, dotfiles are not served (except `.well-known`), Bun's development error page is always off, and prerendered 404 and 500 pages, a locale's own among them, are read locally.
- **A production lifecycle.** `SIGTERM` lets the responses in flight, their background work, and the log finish (within `shutdownTimeout`, all of which an open event stream takes unless the app closes it in a `SIGTERM` listener of its own), then exits. Event streams outlive the idle timeout, which defaults to 125 s rather than Bun's 10. Bodies over `maxRequestBodySize` get 413. A port in use exits 1. An unhandled rejection is logged with the request it came from, not fatal. Every page module loads before the server listens.
- **Sessions and images.** Sessions work with no driver configured, on files under the working directory. `astro:assets` transforms images with Sharp on Bun.
- **No runtime dependencies.**

## Options

```js
bun({
  idleTimeout: 125, // seconds without a byte before Bun closes a connection, which it does within 4 s more; keep it above the time a reverse proxy keeps its connections to the server, 2 minutes in Caddy
  maxRequestBodySize: 128 * 1024 * 1024, // bytes; larger bodies get 413, before the app runs when they declare their length
  shutdownTimeout: 8000, // milliseconds a stop may take: the responses in flight, then their background work and the log
  streaming: true, // send pages as they render
  preload: true, // load every page module at startup
  precompress: true, // write Brotli and gzip copies of text files at build time
  staticMemoryBudget: 64 * 1024 * 1024, // bytes of static files kept in memory, smallest first
});
```

## Behind a reverse proxy

List the public host so Astro builds its URLs, its CSRF check, and `Astro.clientAddress` from what the proxy forwards:

```js
export default defineConfig({
  security: {
    allowedDomains: [{ hostname: "example.com", protocol: "https" }],
  },
});
```

The proxy sends `Host` (or `X-Forwarded-Host`) and `X-Forwarded-Proto`. Each entry matches protocol, host, and port together, as in Astro's Node adapter: with `protocol: "https"`, a request matches only when `X-Forwarded-Proto` is `https`. Without a match the request URL is `http://localhost:<port>`, and the client address is the socket's.

`Astro.clientAddress` is the first `X-Forwarded-For` entry, so the proxy must overwrite that header. One that adds to it (nginx's `$proxy_add_x_forwarded_for`, HAProxy's `option forwardfor`) or passes it on lets a visitor choose their address. Caddy overwrites it by default. In nginx:

```nginx
location / {
  proxy_pass http://127.0.0.1:4321;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_set_header X-Forwarded-For $remote_addr;
  proxy_buffering off; # otherwise it can hold streamed pages and event streams until they end
}
```

Pages rendered on demand are sent uncompressed: compress them in the proxy. With a `base`, the proxy keeps the prefix: files and prerendered pages answer only under it.

## In a container

```dockerfile
FROM node:26.15.0-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

FROM oven/bun:1.5.0-slim
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# Where the default sessions are written, by the `bun` user.
RUN install -d -o bun -g bun node_modules/.astro/sessions
ENV HOST=0.0.0.0 PORT=4321
USER bun
EXPOSE 4321
CMD ["bun", "--no-env-file", "./dist/server/entry.mjs"]
```

The server handles `SIGTERM` itself as PID 1. Default sessions last as long as the container: to keep them across deploys, to share them between containers, or in a read-only one, give Astro a session driver.

## One executable

`bun compile` turns the build into one executable that holds the server, its dependencies, and the static files, so it runs without `dist/` or `node_modules` beside it:

```sh
astro build
bun compile ./dist/server/entry.mjs --asset dist/client --asset dist/server/static --outfile app
HOST=0.0.0.0 PORT=4321 ./app
```

`dist/server/static` is what the adapter's build writes about the client files: their manifest and compressed copies. The executable starts faster and uses less memory than `bun ./dist/server/entry.mjs` ([measured](./docs/design.md#one-executable)), reads no `.env` file, and runs on the operating system and architecture it was built on. `bun compile` is experimental in Bun 1.5: its [docs](https://bun.com/docs/compiler/compatibility) list what else differs from running the source. Its warnings about Sharp are expected.

## Your own Bun.serve

With `ASTRO_BUN_AUTOSTART=disabled`, the built entry starts nothing and exports what the server is made of, for an app that adds routes or WebSockets of its own. The server is then the app's: the adapter's `idleTimeout`, `maxRequestBodySize`, and `shutdownTimeout` do not apply to it, and the app handles `SIGTERM` (`await server.stop()` lets the responses in flight finish). Once the entry is imported, an unhandled rejection is logged and does not end the process, whether a page or the app's own code left it; to end on one, add an `unhandledRejection` listener that exits.

```js
process.env.ASTRO_BUN_AUTOSTART = "disabled";
const { handler, routes } = await import("./dist/server/entry.mjs");

Bun.serve({
  idleTimeout: 125, // Bun's default, 10, resets a slower render
  routes: {
    ...routes,
    "/health": new Response("ok"),
    "/socket": (request, server) =>
      server.upgrade(request) ? undefined : handler(request, server),
  },
  fetch: handler,
  websocket: { message: (socket, message) => socket.send(message) },
});
```

## Why this exists

Astro has no official Bun adapter, and its team has said it does not plan Bun-specific code. Reviewed against Astro 7 and Bun 1.4 in November 2026, none of the adapters the community has published so far is safe to run in production as-is. Their issues fall in three groups.

**Security**

- Path traversal: the request path is decoded and joined to the client directory, so a path with encoded `../` segments reads files outside it.
- The `Host` header trusted as sent. Bun builds `request.url` from it, and Astro derives `Astro.url` and its CSRF origin check from that URL; Astro's own Node adapter only trusts a host listed in `security.allowedDomains`.
- A response cache keyed by path alone that stores answers carrying `Set-Cookie` or `Cache-Control: private`: one user's response, cookies included, served to another.
- Stack traces sent to visitors: Bun's development error page left on, or `error.stack` written into the page as unescaped HTML.
- Prerendered 404 and 500 pages fetched over HTTP from the server itself instead of read locally, the pattern behind Astro's own SSRF advisories.

**Production**

- `SIGTERM` exits without draining: requests in flight are cut on every deploy.
- Bun's 10-second idle timeout left at its default: a render slower than that, or a quiet event stream, is reset mid-response.
- Static files whose name has `@`, `+`, `,`, `=` or `:` (`logo@2x.png`) answered 404.
- The build machine's absolute paths written into the bundle, so a build moved into a container, or made on Windows, cannot find its files.
- Astro's warnings silenced after startup.

**Compatibility**

- Adapters on the deprecated Astro 5 entrypoint API, or calling methods Astro 7 removed: they do not start.
- `astro preview` fails when the Astro CLI runs on Node, its default runtime.
- Build hooks that call Bun-only APIs, which forces the whole Astro CLI to run under Bun, a setup Astro does not support.
- Redirects from the config, and directory indexes of prerendered pages, answered 404.

## Requirements

- Astro 7.5.4 or later within 7.x.
- Bun 1.5.0 or later, to run the server.
- The Node version Astro requires, for `astro dev` and `astro build`.

## Development

[docs/development.md](./docs/development.md). Security reports: [.github/SECURITY.md](./.github/SECURITY.md).

## License

[MIT](./LICENSE)
