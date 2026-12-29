# Design

What the adapter must do for Astro 7 on Bun 1.5, and how. Checked against `astro` 7.5.4, `@astrojs/node` 11.2.3, `@types/bun` 1.5.0, and Bun's source at `bun-v1.5.0`.

## Two pieces

| Piece                        | Runs                                                             | Does                                                                                                                                                                                                                                             |
| ---------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Integration (`src/index.ts`) | In the Astro CLI, on Node or Bun, during `astro dev` and `build` | Registers the adapter, sets the image endpoint, session default and `build.redirects`, passes its options to the runtime through a Vite virtual module, and appends the integration that hashes and compresses the client files after the build. |
| Runtime (`src/server.ts`)    | On Bun, bundled into `dist/server/entry.mjs`                     | Creates Astro's `App`, starts `Bun.serve`, serves static files, prepares each request for Astro (host, client address, environment), renders, and runs the server's lifecycle.                                                                   |

Everything else Astro does inside `app.render()`: routing, middleware, actions, server islands, cookies, i18n, redirects and rewrites, CSP, sessions, route caching, `src/fetch.ts`. The adapter neither knows nor touches them.

## Astro's contract

### Registration

```ts
setAdapter({
  name: "@pauserratgutierrez/astro-bun",
  entrypointResolution: "auto",
  serverEntrypoint: new URL("./server.js", import.meta.url),
  previewEntrypoint: fileURLToPath(new URL("./preview.js", import.meta.url)),
  adapterFeatures: { buildOutput: "server", middlewareMode: "classic" },
  supportedAstroFeatures: {
    serverOutput: "stable",
    hybridOutput: "stable",
    staticOutput: "stable",
    envGetSecret: "stable",
    sharpImageService: "stable",
  },
});
```

- `entrypointResolution: "auto"`: the server entrypoint's top-level code is the server. The `"explicit"` API (`createExports`, `start`, `args`, `exports`) is deprecated.
- Both entrypoints are given by location next to the integration's own file, so they resolve the same from `node_modules` and from a checkout. `previewEntrypoint` is a path: Astro resolves it with `require.resolve`, which takes no file URL.
- Build-time options reach the runtime through `virtual:astro-bun:config`, a Vite plugin registered in `astro:config:setup`. The server entrypoint is given by its location, so Vite bundles it into `dist/server` whatever the app keeps external (built with npm and pnpm, through a package that depends on the adapter, and with `ssr.external: true`).
- Hooks: `astro:config:setup` (config, Vite plugin, and the static-files integration appended), `astro:config:done` (`setAdapter`); the appended integration's `astro:build:done` (manifest and compressed copies, once the app's other integrations wrote their files).
- No `setPrerenderer`: Astro's default prerenderer suits pages that use no `Bun.*` API, and a custom one turns off `parallelPrerender`.

### Runtime API

| API                                                                                                              | Use                                                                                                                                                                                                     |
| ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createApp({ streaming })` from `astro/app/entrypoint`                                                           | The `App`, with the manifest and `src/fetch.ts` already wired.                                                                                                                                          |
| `setGetEnv((key) => process.env[key])` from `astro/env/setup`                                                    | Secrets for `astro:env/server`, before the first render.                                                                                                                                                |
| `app.match(request, true)`                                                                                       | The route, prerendered ones included. A prerendered page or endpoint is matched again with `app.match(request)`, so a lower-priority on-demand route can answer; a configured redirect keeps its match. |
| `app.render(request, { addCookieHeader: true, clientAddress, routeData, prerenderedErrorPageFetch, waitUntil })` | The `Response`, which Bun sends as it is.                                                                                                                                                               |
| `app.manifest` (`base`, `trailingSlash`, `buildFormat`, `assetsDir`, `buildClientDir`, `buildServerDir`)         | Static file resolution.                                                                                                                                                                                 |
| `app.getAllowedDomains()`, `BaseApp.validateForwardedHost()`                                                     | The hosts a request's URL is kept for.                                                                                                                                                                  |
| `app.getLogger()`, `app.adapterLogger`, and its `options.destination.close()`                                    | Logs through the destination the app configured, closed on shutdown.                                                                                                                                    |

### What Astro leaves to the adapter

1. **The `Host` header.** Astro applies `X-Forwarded-Proto`, `-Host`, and `-Port` itself, and only with `security.allowedDomains`, but it never validates `Host`, and Bun builds `request.url` from `Host`. A host outside `allowedDomains` makes the URL `http://localhost:<port>`, as `@astrojs/node` does (GHSA-m8p5-r7qv-cx4c). Whether an entry allows a protocol, host, and port is Astro's own check, the public `BaseApp.validateForwardedHost`. Which protocol and port each host is checked with is chosen in `src/request.ts`, as `createRequestFromNodeRequest` does, since Astro does not export `validateForwardedHeaders`; `X-Forwarded-Port` is checked by writing it into the host. A unit test compares the choice with `createRequestFromNodeRequest`. Checking through Astro costs a request behind a proxy 1 to 2 µs more than a copy of its rules did, 3 or more when an entry names a port, and leaves no copy to keep up to date.
2. **The client address.** The socket's, from `server.requestIP(request)`; the first `X-Forwarded-For` entry only when `Host` or `X-Forwarded-Host` validated. It is passed as `app.render()`'s `clientAddress` option, whose default reads the same value from a symbol on the request.
3. **Prerendered 404 and 500 pages,** through `prerenderedErrorPageFetch`. Without it Astro fetches them over HTTP from `http://localhost` with no port.
4. **Static files and prerendered pages.**
5. **The lifecycle:** startup, graceful shutdown, timeouts, body limit, errors.

## Architecture

### Layout

```
src/
  index.ts          integration: setAdapter, config, Vite plugin; appends the static-files integration
  static-files.ts   shared by build and server: manifest shape, file listing, hash
  static-build.ts   build: hashes and compresses the client files, writes the manifest (node:zlib)
  server.ts         server entrypoint: createApp, Bun.serve, signals; exports handler and routes
  static.ts         server: the client files into Bun.serve routes, from base/trailingSlash/format
  request.ts        host validation, client address
  preview.ts        astro preview, in the CLI's process: runs the server on Bun beside it
  preview-child.ts  the server as preview runs it, ending when the CLI does
types/
  virtual.d.ts      the type of `virtual:astro-bun:config`; outside src/, whose every file the build writes to dist/
test/
  *.test.ts         bun test, unit and fixture suites
  fixtures/         small Astro projects, built with the Astro CLI on Node
```

Build-time code uses `node:*` only, so `astro build` works on Node and on Bun. Runtime code runs only on Bun and uses `Bun.*` freely.

### Build: hashes and compressed copies

Astro puts the adapter first among the integrations, so its own `astro:build:done` runs before the others write their files (a sitemap, a search index, icons). The adapter therefore appends a second integration, `@pauserratgutierrez/astro-bun/static-files`, during `astro:config:setup`; Astro runs it after the app's own integrations, though not after one that another integration adds with `updateConfig`: the server hashes that one's files at startup and sends them uncompressed. Its `astro:build:done`:

1. Lists `dist/client`, leaving out dotfiles except `/.well-known/`.
2. Records each file's size and content hash (the base of its ETags; a file that is not compressed is read in chunks, since Node reads none over 2 GiB whole).
3. Compresses text files, and the other formats that shrink (icons, uncompressed fonts, WebAssembly), of 512 bytes or more once, at the highest levels (Brotli 11, gzip 9), and keeps a copy only when it saves at least 10%. There is no zstd copy: a browser that takes zstd takes Brotli, and over 697 files (the 200 of a real app's build, 452 of up to 300 KB, and 45 of up to 6 MB, among them scripts, source maps, JSON, fonts, and WebAssembly) zstd 19 was never smaller than Brotli 11. Copies go to `dist/server/static/compressed/`, so the client directory keeps only what the build put there, in a directory for each encoding: a copy keeps its file's name, which Bun sends in `Content-Disposition` for some types (XML) read from disk. With the Astro CLI on Bun 1.5 this step is much faster: a 1.4 MB script took 107 ms at Brotli 11 against 2,688 ms on Node 26, and the copies came out within about 1% of Node's sizes. One encoding is made after the other, so two builds of the same source write the same manifest.
4. Writes `dist/server/static/manifest.json`. The manifest and the copies share `dist/server/static/`, so [`bun compile`](#one-executable) embeds both with one `--asset`.

### Runtime: static files

At startup the server lists `dist/client` again: the files on disk are the ones served. The manifest gives their hashes and compressed copies; a file it does not list (copied in after the build), or lists with another size (edited after it, as a container's entrypoint that fills in a placeholder does), is hashed then and sent uncompressed, and the startup logs how many. The check is one `stat` a file: 15 ms of the 114 that loading 5,000 files takes on Linux. An edit that keeps the size is not seen. Those files are read whole, with `bytes()`: a stream for each of 5,000 at once fails with `EMFILE` under the usual limit of 1,024 descriptors (measured on Linux). A directory it cannot read, or a file it reads then (into memory, or to hash it), ends the start with the error, which names it, and either ends the build; a listed file sent from disk answers 500 instead, logged, when it is asked for. Only a missing client directory counts as no files. A symbolic link to a file is not listed, so it is not served, while the files of a linked directory are, on Linux (both checked). Vite copies what the links in `public/` point to, so only a link made after that copy is affected, such as those of a Kubernetes ConfigMap mounted there. Each file's URLs come from `base`, `trailingSlash`, and `build.format` in the app's manifest: its own path, a page's clean URL, and a redirect (301, query kept) from the other form of the trailing slash. Then:

| File                                                                 | Served as                                                                  | Why                                                                                                           |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| In memory, no compressed copy (png, woff2)                           | A static `{ GET: new Response(blob, { headers }) }` route                  | Buffered once; Bun answers it, its 304 (our ETag), and HEAD with no JavaScript. Other methods go on to Astro. |
| In memory, with compressed copies                                    | A `{ GET: handler }` route that picks the smallest copy the client accepts | `Vary: Accept-Encoding`, one ETag per encoding, 304; HEAD from GET.                                           |
| Not loaded whole by a page (video, a PDF), or over the memory budget | The same handler with `Bun.file(path)` bodies, each made once at startup   | Bun handles Range on the file itself and uses `sendfile` on Linux plain TCP for files of 1 MiB or more.       |
| A redirect from `trailingSlash`                                      | A `{ GET: handler }` route                                                 |                                                                                                               |
| Anything else                                                        | `fetch`, the fallback                                                      | First a lookup of the decoded path among the files, then Astro.                                               |

Measured on Bun 1.5.0: a route key matches the request's raw path, so `/caf%C3%A9.txt` misses `/caf%c3%a9.txt` and `/logo@2x.png` misses `/logo%402x.png`. Keys are encoded as browsers send paths, and `fetch` looks up any other spelling, decoded, in a map of the files, where repeated slashes count as one, as where Astro matches its own routes, except at the end, where Astro redirects them. The `base` is decoded first: Astro takes it percent-encoded (`/gu%C3%ADa`). A key with a segment that starts with `:` is a parameter that answers every path of its length, and `*` is a wildcard, so a file with such a name is answered from the map only. A static route answers every method, so a file is always a `{ GET }` route. No static request makes a filesystem call except for files read from disk, and only listed paths exist. Bun's `{ dir }` routes are not used: they cannot set response headers (no `immutable`), they serve dotfiles, and their index and trailing-slash rules do not follow Astro's `trailingSlash`. Nor are file routes (a `Response` of a `Bun.file()` as a static route) used for files over the budget, though Bun answers them, with our headers, their 304, Range, and HEAD, without JavaScript: they open the file for every request, a 304 included, so they answered 62% fewer 304s per second than the handler, for 6 to 11% more 200s (measured on Bun 1.5.0, Windows).

Only what a page loads whole goes to memory (text, images, fonts, 3D models, JSON, XML, WebAssembly); video, audio, PDFs, archives, and any type Bun does not know stay on disk whatever their size: Bun answers a Range (206, 416, `If-Range`) for a file, and sends bytes in memory whole with a 200 (measured on Bun 1.5.0), while [Safari needs ranges](https://developer.apple.com/library/archive/documentation/AppleApplications/Reference/SafariWebContent/CreatingVideoforSafarioniPhone/CreatingVideoforSafarioniPhone.html) to play them, a download resumes with them, and map tiles in one archive (PMTiles) are read only by range. A small file of such a type that is fetched whole, a Pagefind fragment for one, takes 31 instead of 13 µs per request on Linux, the client's share included, and a 304 takes 9 instead of 7. Text goes out with `charset=utf-8`: Bun leaves it out of types such as Markdown, which a browser then reads as windows-1252.

A file in memory is a `Blob`: `new Response()` shares a Blob, but copies a `Uint8Array` on each call. The handler's 200 is made by the first request for each copy, and every request gets its `clone()`, which shares the body and answers the same on the wire (status, headers, Range, `If-Range`, and HEAD compared, from memory and from disk). Each `Accept-Encoding` value is parsed once, and up to 64 are kept. Measured in one process on Bun 1.5.0, the clone took the handler from 1.07 to 0.40 µs for a compressed copy and from 1.10 to 0.62 µs for a 304; over HTTP that is within the noise of the measurement. With 5,000 files and their 8,000 copies the heap is 36.6 MiB once the server starts and 40.7 when every copy has been asked for; making every 200 at startup took 4 to 9 more. An ETag names its encoding after a dot, not a hyphen: Caddy's `encode` takes `-gzip` for a suffix of its own and strips it from `If-None-Match`, so a gzip copy never got its 304 (measured with Caddy 2.11).

### Runtime: a request Astro renders

```
fetch(request, server)
  CONNECT: 501
  host valid for allowedDomains (with the validated X-Forwarded-Proto)?
    yes: the request as it is, no new Request
    no:  new Request(`http://localhost:${port}${pathAndQuery}`, request); with a body, its method, headers, body, and signal instead of request
  HEAD: a copy of that request, with a signal Astro can abort too
  clientAddress = forwarded client when the host validated, else server.requestIP(request)
  route = app.match(request, true); a prerendered page or endpoint is matched again with app.match(request)
  response = await app.render(request, { addCookieHeader: true, clientAddress, routeData: route, prerenderedErrorPageFetch, waitUntil }),
             in an AsyncLocalStorage that holds request.url for the unhandledRejection listener
  a text/event-stream response: server.timeout(request, 0)
  return response
```

A request with no body moves to localhost as `new Request(url, request)`, which took 2 to 3% off a light endpoint's whole render. One with a body does not: Bun splits the body in two and keeps in memory what the half nobody reads holds, 322 MiB at the peak of a 300 MiB upload against 34 MiB (measured on Bun 1.5.0).

An error is a plain-text 500, logged through `adapterLogger`; a client that already left (`request.signal.aborted`) is not logged as one. The `error` handler of `Bun.serve` never returns a stack.

### Startup and shutdown

- Startup: `setGetEnv`, the signal handlers (not with `ASTRO_BUN_AUTOSTART=disabled`), `createApp`, `await app.getLogger()`, preload every page module (`app.manifest.pageMap`, when present), load the static routes, then, unless `ASTRO_BUN_AUTOSTART=disabled`, `Bun.serve` and the listening line. A port in use is a clear error and exit code 1, once the log destination has closed. A signal before the server listens exits 0 at once: a container's first process gets no signal it has no handler for, so a slow page module would otherwise hold a stop until it is killed.
- Shutdown on `SIGTERM` or `SIGINT`, all of it within `shutdownTimeout` (8 s by default, under Docker's 10 s): `await server.stop()`, which closes idle keep-alive connections, waits for responses in flight, and gives a connection that has not sent a whole request head 10 s to do so (Caddy can leave some open after a burst of requests, and the stop then takes the whole deadline; `server.closeIdleConnections()` leaves them open too, and forcing the stop once `server.pendingRequests` is 0 cuts slow downloads: measured on Bun 1.5.0), or `server.stop(true)` at the deadline, which cuts them and aborts their signals; then the pending `waitUntil` promises; then the log destination's `close()`, whose promise Astro's `logger.close()` drops; then the process exits 0.
- A second signal exits at once, with 1, unless it comes within 500 ms of the first: `bun run` passes on a signal its whole process group got (Ctrl+C, systemd's default `KillMode`), so the server gets it twice, up to 1 ms apart, or 110 ms with a busy event loop (measured on Bun 1.5.0, Linux). Nothing but the time tells the two cases apart.

### Composition

`dist/server/entry.mjs` exports `handler(request, server)` and `routes`. With `ASTRO_BUN_AUTOSTART=disabled` it starts nothing, so an app can run its own `Bun.serve` (WebSockets through `server.upgrade`, its own routes) and hand the rest to Astro. The server and the process are then the app's: it sets the timeouts and limits, and handles the signals. The listener for [unhandled rejections](#decisions-and-edge-cases) is set all the same, as Astro's Node adapter does in middleware mode: without one, a rejection a page leaves ends the app's whole server, and one left as a page module loads ends it right after its start unless the app sets a listener of its own before it imports the entry. The cost: a rejection of the app's own code is logged and not fatal either, so an app whose start fails in a promise nobody awaits stays up, serving nothing, while something else (a timer, a database pool) keeps the process alive. When nothing does, it exits 1 (tested): a rejection outside any render sets `process.exitCode`, as in the Node adapter, so an app that ends by itself later, with no code of its own, exits 1 too. A failure the app awaits at the top level exits 1 at once. Work handed to `waitUntil` is not waited for.

### One executable

`bun compile ./dist/server/entry.mjs --asset dist/client --asset dist/server/static` compiles the server and its dependencies ahead of time into one executable and embeds the files it reads: Bun's docs give the command for Astro with `--asset dist/client`, and the adapter's build adds `dist/server/static`, which always exists. In the executable the entry and its assets keep their places relative to each other under Bun's virtual root, so the client directory, which Astro resolves from the entry, is the embedded one, and each file is sent from the executable's own bytes, with no copy in the heap; Sharp's native library is embedded when the app imports it, with warnings from Sharp's lookups of other platforms' packages. `--asset dist` does not work: the server's chunks then load as files, not as compiled modules. Nor does an executable named `server` or `client`: on Linux Bun refuses to build it, since its entry would take the path of the embedded directory of that name. The executable reads no `.env` file (checked), and runs only on the platform it was built on.

Tested: the `static` build compiled and run from a directory without it, serving pages, compressed copies, a redirect, and the 404 page. Checked by hand on Windows and Linux: the `ssr` build, with an image through Sharp. Measured on Windows against `bun --no-env-file entry.mjs` with the `ssr` build, 16 requests at a time from the same machine: start 31 against 56 ms, 34 against 58 MiB, and `/info` 16.9k against 14.5k requests per second after 15 s of warm-up. Bun's own measurements put a warmed-up JIT ahead on some servers, so compare on the app before relying on the throughput.

### Preview

The Astro CLI imports `previewEntrypoint` in its own process, usually Node. The preview module runs `bun preview-child.js dist/server/entry.mjs` in the project's directory with `HOST` and `PORT` (Bun loads its `.env` files, as for local work), through `fork`, and returns `{ host, port, closed(), stop() }` once the child sends a message on its IPC channel. The child sends it when the entry module has run, which is when `Bun.serve` listens; a server that cannot listen exits first, so `astro preview` fails with exit code 1 instead of reporting whatever else holds the port, and so it does when the server fails later (tested). When the CLI ends, however it ends (on Windows a kill runs no handler), the channel closes and `preview-child.js` exits, so no server outlives it. The preview waits for a slow start as long as it takes; `astro preview --background` gives up after 30 s on its own. `ASTRO_BUN_AUTOSTART` does not apply to it, nor do Astro's `server.headers` and `--open`. A missing Bun is a clear error.

### Development

`astro dev` is Vite and does not involve the adapter. It runs on Node by default; code that calls `Bun.*` needs `bun --bun astro dev`, which Astro does not officially support. Running dev-time server code inside Bun while the CLI stays on Node would need a custom Vite environment built on Astro internals and a Vite API still in its release-candidate phase: not planned.

## Decisions and edge cases

- **Server.** `Bun.serve`, never `node:http`.
- **`development`.** Always `false`; otherwise Bun's error page shows source code to visitors. It is off by default since Bun 1.5, but `bun --hot` and `bun --watch` turn it on.
- **`reusePort`.** Not set: off by default, so a second server on a port in use exits 1 and says why (tested on Linux).
- **`idleTimeout`.** Bun closes a connection that sends and receives no byte for N to N + 4 s, never sooner, before the first byte and mid-stream (`idleTimeout: 2` cut between 2.2 and 5.9 s), and before the first request, but not before the first byte of the answer to a request that had a body: a `POST` whose render hangs is never cut. A client that reads a download too slowly counts as quiet too: 60 s cut every one that read 4 KB/s, some at 8 to 20 KB/s, depending on the network, and none at 24 KB/s, and 2 s cut one that read 32 KB/s. Bun's default, 10, resets a render slower than that to its first byte; the adapter's is 125 s. It has to be above a reverse proxy's keep-alive (Caddy's is 2 minutes, nginx's 60 s), since Bun sends no `Keep-Alive` header and a `POST` sent on a closing connection gets a 502: through Caddy with 20 ms between them, some did at 60 s and none at 125 s. Event streams get `server.timeout(request, 0)`, which lasts until the connection's next request, not the end of the response: a client that vanishes after its stream ended leaves the socket open. All measured on Bun 1.5.0.
- **Body size.** `maxRequestBodySize`: a body with a larger `Content-Length` gets 413 before JavaScript runs. A chunked body is counted as it arrives: past the limit Bun aborts `request.signal`, the body's read rejects, and the client gets 413, while Astro logs the read's error (measured on Bun 1.5.0). Default 128 MiB, Bun's, also when the option is absent. Actions and server islands have their own limits in Astro.
- **Host.** As `@astrojs/node`, by Astro's own check, without a new `Request` when the host is valid. Only a plain `hostname[:port]` matches; anything else (with `/`, `\`, `@`, `%`, or none) or a malformed port moves the request to localhost instead of failing it (GHSA-qh8j-hqjv-7m4x). An entry matches protocol, host, and port together: `X-Forwarded-Proto` counts only when an entry allows it for the host in use, `X-Forwarded-Host` without it is matched with the server's protocol, `port: "443"` matches an https host without a port, protocols compare ignoring case, and an empty `protocol` or `port` counts as none. Compared with Astro 7.5.4's `createRequestFromNodeRequest` over 2,487,936 combinations of entries, server protocol, `Host`, and `X-Forwarded-*`: the same URL and client address in each, but for an entry whose own port is past 65535, which allows nothing here.
- **CONNECT.** 501: Bun takes its target for the URL whatever `Host` says, so `CONNECT http:evil.example/` would choose the origin, and a 200 would promise a tunnel. Node's server closes the connection.
- **Client address.** The socket's; `X-Forwarded-For` only when `Host` or `X-Forwarded-Host` validated, as in the Node adapter.
- **Cache headers.** `public, max-age=31536000, immutable` on files under `build.assets`, `no-cache` on the rest, revalidated by ETag. The handlers ignore `If-Match`; on a static route Bun answers it, 412 when it does not name the ETag. That 412, and Bun's 416 to a range past the end of a file on disk, carry the file's own `Cache-Control`, `immutable` included, which `@astrojs/node` leaves out of both (measured on Bun 1.5.0).
- **Trailing slash.** Each page's URLs are computed at startup from `base`, `trailingSlash`, and `build.format`; a redirect goes to a path from the file listing, so it never leaves the site (GHSA-r557-wffq-wvrc), and keeps the query string. Its `Location` is percent-encoded as the route keys are: a header takes no character past Latin-1, so a page named `日本語` would answer 500.
- **Error pages.** `prerenderedErrorPageFetch` from the static files, by the path Astro asks for, which with i18n is the locale's own page (`/es/404/index.html`), without the caching headers of that page's URL: no I/O for files in memory, no SSRF. With `build.format: "preserve"` Astro asks for `404/index.astro` as `404.html` and writes it to `404/index.html`. Checked over 66 builds: every `build.format` and `trailingSlash`, with a `base` plain, not ASCII, and percent-encoded, a locale path that is not ASCII, and pages in memory and on disk. With a percent-encoded `base` Astro does not see the locale and asks for the root's page.
- **Client disconnects.** `request.signal` aborts when the client leaves (the same `Request`, or a copy with its signal; tested). What the app throws then, Astro logs as any other error; the adapter logs nothing of its own.
- **HEAD on an endpoint.** Astro answers it from the endpoint's `GET` and drops the body, which it cancels (withastro/astro#19192). Before that it calls the function an adapter leaves on the request to abort its signal, as `@astrojs/node` does; with none, an event stream that clears its timer only on `request.signal` writes to a closed stream and ends the process (measured on Bun 1.5.0). Nothing aborts the signal of Bun's own `Request`, so a HEAD, and only a HEAD, gets a copy with one that Astro or the client's leaving aborts (tested).
- **Mid-stream failures.** A page that fails after its first bytes ends the connection unfinished, so no client or cache keeps it as whole. Astro logs the error once, through the configured logger; a client that already left is not logged. The adapter adds nothing: the body goes to Bun untouched, since a wrapper took 7 to 24% more CPU for a streamed page (measured on Bun 1.5.0). Bun 1.5 also prints such a failure to stderr itself, with its source line, past every handler the app has (`error()`, `unhandledRejection`, `uncaughtException`), as its own tests require; not for a client that already left. Tested with the JSON logger: one `error` record per failure, and Bun's report.
- **Unhandled rejections.** Logged through `adapterLogger`, with the URL of the request whose render left it, as in Astro's Node adapter: `app.render()` runs in an `AsyncLocalStorage` that holds `request.url`, which Bun hands to the `unhandledRejection` listener. A component that renders after an `await`, once the page streams, is named too (tested, with an endpoint). A rejection outside any render, or from code that runs while a module first evaluates (oven-sh/bun#32693), is logged without one. The listener is set before the page modules load, since one may leave a rejection as it does. The store cost a render with 20 `await`s 0.02 to 0.04 µs (measured on Bun 1.5.0). An error is logged as its stack, as Astro logs one, not with `util.inspect`: that adds the cause, but also the error's own properties, which for an HTTP client's are the headers it sent.
- **Page preload.** `preload` (on by default) loads every module of `app.manifest.pageMap` before the server listens; one that fails is logged and its page fails on request, as it would have. The loaded module replaces its loader in the map, since an `import()` of a module already loaded still costs: with the rest of a render, 12.5 µs instead of 15.7 for an endpoint, and 25.9 instead of 30.7 for a page (measured on Bun 1.5.0). This removes each page's cold start, and avoids Bun losing an `AsyncLocalStorage` store, the app's own and the adapter's, while a dynamic `import()` evaluates (oven-sh/bun#32693, still open in Bun 1.5.0).
- **`waitUntil`.** Passed to `app.render`, so a route cache provider can write off the response path; the pending work is awaited on shutdown, within `shutdownTimeout`.
- **Sessions.** With `session` enabled and no driver: `fsLite` in `sessions` under `cacheDir` (`node_modules/.astro/sessions` by default), as Astro's Node adapter since 11.2.0. The driver resolves a relative path in its working directory: a build writes the path from the project, so the bundle holds none from the build machine and the server keeps them under its working directory (tested); `astro dev` takes the absolute path, so a dev server started from another directory with `--root` keeps them in the project (checked by hand). A container's user must be able to write there (the README's Dockerfile makes the directory for it), and a read-only one needs a driver of its own. `session: false` changes nothing.
- **Images.** `image.endpoint` is `astro/assets/endpoint/node` in production (reads files; works on Bun), and Astro's own default in development; `build.redirects: false`, as the Node adapter sets.
- **Environment.** `setGetEnv((key) => process.env[key])`. Bun loads `.env*` from the working directory on its own: production runs `bun --no-env-file`.
- **Paths.** The client and server directories are those of Astro's manifest, relative to the entry file, also when `build.serverEntry` puts it in a directory of its own: the adapter writes no absolute path from the build machine into the bundle (tested on Windows and Linux). So `dist/` runs from another directory with `node_modules/` beside it: checked on Windows with the `ssr` build moved and its source renamed (a page, an image through Sharp, the prerendered 404, a 500). Astro still writes the `file` of imported `.astro` modules, as it documents, and a server directory it reads only when the entry has no file URL.
- **PID 1.** The server handles `SIGTERM` itself, so it drains as a container's first process with no init, also when that is `bun run start`: `docker stop` waited for a response in flight, which arrived whole, and exited 0. A stop while a page module still loaded took 0.5 s (measured on Bun 1.5.0).
- **HTTP/2 and HTTP/3.** Experimental in Bun 1.5: left to the reverse proxy.

## Astro features

| Feature                                                                                                                                                                                                                                                                                                           | Adapter code | How                                                |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | -------------------------------------------------- |
| On-demand pages and endpoints, middleware, actions, server islands, redirects and rewrites, cookies, i18n by prefix and by domain (whose hosts `security.allowedDomains` lists), view transitions, content collections, `src/fetch.ts`, the in-memory route cache, CSP headers on rendered pages, fonts, prefetch | None         | `app.render`                                       |
| Static and hybrid output (`prerender`)                                                                                                                                                                                                                                                                            | Yes          | Static routes; the two-step match                  |
| `astro:env` secrets                                                                                                                                                                                                                                                                                               | One line     | `setGetEnv`                                        |
| `Astro.clientAddress`                                                                                                                                                                                                                                                                                             | Yes          | `requestIP`, or `X-Forwarded-For` after validation |
| `security.allowedDomains`, `X-Forwarded-*`, `security.checkOrigin`                                                                                                                                                                                                                                                | Yes          | `Host` validation; Astro does the rest             |
| Prerendered 404 and 500                                                                                                                                                                                                                                                                                           | Yes          | `prerenderedErrorPageFetch`                        |
| Sessions                                                                                                                                                                                                                                                                                                          | Config       | Default driver                                     |
| `/_image` and Sharp                                                                                                                                                                                                                                                                                               | Config       | The Node image endpoint                            |
| `waitUntil` (cache providers)                                                                                                                                                                                                                                                                                     | Yes          | Tracked promises, awaited on shutdown              |
| `base`, `trailingSlash`, `build.format`                                                                                                                                                                                                                                                                           | Yes          | Routes computed at startup                         |
| `astro preview`                                                                                                                                                                                                                                                                                                   | Yes          | A Bun child process                                |

## Options

```ts
bun({
  idleTimeout?: number; // 125 (seconds)
  maxRequestBodySize?: number; // Bun's, 128 MiB
  shutdownTimeout?: number; // 8000 (ms)
  streaming?: boolean; // true
  preload?: boolean; // true: load every page module at startup
  precompress?: boolean; // true: Brotli and gzip copies of text files at build time
  staticMemoryBudget?: number; // 64 MiB: bytes of static files kept in memory, smallest first
});
```

The address comes from `HOST` and `PORT`, else Astro's `server.host` and `server.port`; an empty `PORT` counts as none, as in Astro's Node adapter. `Infinity` is no limit, for `maxRequestBodySize`, `shutdownTimeout`, and `staticMemoryBudget`. `ASTRO_BUN_AUTOSTART=disabled` for composition. An option is added only when a real case needs it.

## Astro internals used

| Internal                                               | Use                                                     | Without it                                    |
| ------------------------------------------------------ | ------------------------------------------------------- | --------------------------------------------- |
| `app.manifest.pageMap`                                 | Page preload, and keeping the loaded modules in it      | No preload: pages load on their first request |
| `Symbol.for("astro.abortRequest")` on a HEAD's request | Aborting `request.signal` before Astro cancels the body | The signal aborts only when the client leaves |

## Tests

- Unit: the decisions on `Host` and `X-Forwarded-*` against Astro's Node adapter, the route matrix (`trailingSlash` × `build.format` × `base`), a client directory that is missing or cannot be read, route keys, encoding negotiation (q-values, smallest copy), ETag matching.
- Fixtures, each built with the Astro CLI on Node and served on Bun:
  - `ssr`: rendering through middleware, a page failing after it started streaming (it ends unfinished and is logged once as a JSON `error` record, which Bun prints too), secrets, request bodies (also once moved to localhost), several `Set-Cookie`, a 500 that shows nothing internal, the prerendered 404, the `Host` and client-address matrix over raw requests (protocol, host, and port matched together), a `CONNECT`, an image through Sharp.
  - `unstreamed`: with `streaming: false`, a page and the 500 page rendered for a thrown error are each sent whole, with their `Content-Length`. Both await 50 ms: Bun sends a stream that has already ended with a `Content-Length` (measured on Bun 1.5.0), so a page with nothing to wait for shows no difference.
  - `static`, `static-base`, `static-file`: encodings, 304 and HEAD on hashed files; names with `@`, accents, spaces, and `%`; `.well-known` and dotfiles; traversal attempts over raw TCP; POST to a static path; config redirects; an on-demand route answering what a prerendered one did not generate; the prerendered 404 and 500; the ranges of a video and of an archive; the charset of Markdown; `base` with `trailingSlash: "always"` from disk with Range, the redirect to a page whose name is not ASCII, and a locale's own 404 page; `build.format: "file"` with `trailingSlash: "never"` and a `base` that is not ASCII; paths with repeated slashes; a file another integration writes at build:done; a file copied in after the build, and one edited then; the `static` build compiled with `bun compile` and run from a directory without it.
  - `lifecycle`: event streams past the idle timeout, 413, client aborts, a HEAD answered from a `GET`, unhandled rejections with their request (an endpoint, and a component that renders while the page streams; in an app's own `Bun.serve` too), an app whose start fails unawaited, default sessions, preload, also of a page module that leaves a rejection or fails, an empty `PORT`, a port in use; on Linux and macOS, `SIGTERM` draining, background work and the log's last lines, `shutdownTimeout`, a signal while a page module loads, one sent twice at once, and a second one.
  - `compose`: an app's own `Bun.serve` with the static routes, Astro's handler, its own route, and a WebSocket, also for a `Host` that makes no URL; an option set to `Infinity`; `astro preview` with the CLI on Node, its server ending with the CLI, and a preview exiting 1 when its server ends or another holds the port.
- `bun run test:linux` runs the suite on Linux from any OS; CI runs it on Ubuntu.

## Not yet

- Measuring a real app on Bun against Node at the same CPU and memory limits: throughput, p95 latency, memory.
- `staticHeaders`: the CSP header of prerendered pages (`astro:build:generated`'s `routeToHeaders`). Pages rendered on demand get theirs from Astro.
- Compressing on-demand responses. Measured on Bun 1.5.0 with a 55 KB page, `CompressionStream` added 26% to its CPU time with zstd 3, 36% with gzip 6, and 46% with Brotli 4, and with all three it held a streamed page's head until the page ended (gzip sent only its 10-byte header); `node:zlib` with a flush after each chunk sends the head at once with all three. A reverse proxy is the usual place for it. Also TLS, unix sockets, and several processes with `reusePort`; trusted proxies by CIDR; Bun-native session drivers (`bun:sqlite`, `Bun.redis`); an image service on `Bun.Image`.
- Conformance cases ported from `@astrojs/node`'s tests, and a weekly CI run against the latest Astro and Bun.

## References

- Adapter API: https://docs.astro.build/en/reference/adapter-reference/
- Upgrading: https://docs.astro.build/en/guides/upgrade-to/v6/, https://docs.astro.build/en/guides/upgrade-to/v7/
- `@astrojs/node` changelog: https://github.com/withastro/astro/blob/main/packages/integrations/node/CHANGELOG.md
- `Bun.serve`: https://bun.com/docs/runtime/http/server, https://bun.com/docs/runtime/http/routing, https://bun.com/docs/runtime/streams
- Bun 1.5: https://bun.com/blog/bun-v1.5, and its breaking changes: https://github.com/oven-sh/bun/issues/49571
- Bun's types: https://github.com/oven-sh/bun/blob/bun-v1.5.0/packages/bun-types/serve.d.ts
