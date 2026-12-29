# Changelog

## 0.9.0

Changes to check when upgrading:

- `idleTimeout` defaults to 125 seconds, from 60: Caddy keeps its connections to the server for 2 minutes, and a `POST` sent on one the server was closing got a 502.
- PDFs, archives, map tiles, and files of a type Bun does not know are read from disk, as video and audio are, so they answer byte ranges with 206. In memory they were sent whole, which broke PMTiles maps and resumed downloads.
- A directory in `dist/client` that the server cannot read ends the build or the start with the error. It used to answer 404 for every static file and log nothing.
- A `CONNECT` request gets 501. Bun takes its target for the request URL, so on a server reached directly it could choose the origin of `Astro.url`, past `security.allowedDomains`.
- The files under `dist/server/static/` changed their names and format: deploy that directory together with the server.
- In an app's own `Bun.serve`, an unhandled rejection is logged and does not end the process, as with Astro's Node adapter. One that a page left ended the whole server, and one left as a page module loaded ended it right after it started. The app's own rejections are no longer fatal either: to end on one, add an `unhandledRejection` listener that exits.

Fixes:

- A locale's own prerendered 404 or 500 page (`src/pages/es/404.astro`) is sent for a path of that locale, where the root's page was.
- A file edited after the build, as by a container's entrypoint that fills in a placeholder, is sent as it is now. Browsers got its old compressed copy, and 304 to its old ETag. An edit that keeps the file's size is still not seen.
- A path with a repeated slash (`/docs//logo.png`) reaches the static file, as with Astro's Node adapter, and a percent-encoded `base` no longer makes every static file answer 404. Nor does a `build.serverEntry` in a directory of its own (`bin/start.mjs`).
- Markdown, YAML, CSV, captions, and calendar files say they are UTF-8.
- Under `bun run`, Ctrl+C or a `SIGTERM` to the whole process group lets the responses in flight finish. `bun run` passes the signal on, so the server gets it twice, and it took the copy for a second one and exited 1 at once.
- A `SIGTERM` while the server starts ends it. As a container's first process it ignored it, until it was killed.
- The server waits, within `shutdownTimeout`, for the configured logger's `close()`, so a logger that sends its lines in batches loses none.
- `Infinity` means no limit for `maxRequestBodySize`, `shutdownTimeout`, and `staticMemoryBudget`. It reached the server as `null`, which kept nothing in memory and cut responses at once. `idleTimeout: Infinity`, which meant Bun's 10 seconds, now stops the start with an error: 0 is no limit there.
- An error with an empty stack, such as a timeout's, is logged with its message, not as a blank line.
- `astro preview` exits 1 when its server fails after it started, waits for a server that takes over 30 s to start, and works with `ASTRO_BUN_AUTOSTART=disabled` in the environment.
- A video or another uncompressed file over 2 GiB no longer fails the build on Node.
- Two builds of the same source write the same static manifest.
- Behind Caddy's `encode`, a client that takes gzip and not Brotli gets its 304s.
- In an app's own `Bun.serve` on a unix socket, pages rendered on demand answer. Each got a 500, unless its host was in `security.allowedDomains`.
- The README's Dockerfile lets the server write its default sessions: every page that stored one answered 500.

Faster and smaller:

- An endpoint or a light page rendered on demand takes 14 to 21% less time: the page modules loaded at startup are kept, not imported again on each request.
- An executable from `bun compile` no longer copies its static files to the heap: 49 MiB instead of 81 with 20 MiB of images.
- `.ico`, `.geojson`, and `.vtt` files get compressed copies.
- The rules of `security.allowedDomains` are Astro's own, called through its public API, not a copy of them.

## 0.8.0

- Requires Astro 7.5.4 or later, which the fix below relies on. It also escapes the attributes of `<astro-island>`, and no longer renders data with an `astro:jsx` property as HTML.
- A HEAD that Astro answers from an endpoint's `GET` aborts `request.signal`, as with Astro's Node adapter, so what the `GET` started stops. With Astro 7.5.4 and earlier versions of the adapter, one HEAD to an event stream that clears its timer only on that signal ended the server.

## 0.7.0

- The build writes Brotli and gzip copies of text files, and no zstd ones. Browsers get what they got: each one that takes zstd takes Brotli, whose copy is smaller. A client that takes zstd and not Brotli now gets gzip, or the file uncompressed if it takes no gzip either. The static files take less memory and disk.
- A static file's 200 is made once and cloned for each request: against 0.6.0, the handler takes less than half the time for a 200 and a little over half for a 304, in less memory.
- With `trailingSlash` `always` or `never`, the redirect to a prerendered page's own URL percent-encodes its `Location`. For a page named `日本語` it answered 500, and for one named `café` or `100%` it sent a malformed URL.
- A promise that a page module leaves rejected as it loads is logged, as any other unhandled rejection is. With `preload`, on by default, it ended the server right after it started.
- An empty `PORT` counts as none, as in Astro's Node adapter: the server listens on the port of the Astro config, where it took any free one.

## 0.6.0

- Requires Astro 7.5.3 or later, for a security fix. With earlier versions and Astro's default config, a slash added to an action's URL (`/_actions/admin.deleteUser/`) stayed in the `action.name` that middleware reads while `admin.deleteUser` ran, which bypassed a check on the name.
- Video and audio files are read from disk whatever their size, so they answer byte ranges with 206, which Safari needs to play them. In memory they were sent whole, with a 200, whatever range was asked for.

## 0.5.0

- Requires Bun 1.5.0 or later, for its fixes to `Bun.serve` and HTTP, among them security fixes. On Bun 1.5 the idle timeout never closes a connection early: `idleTimeout` seconds without a byte close it within 4 s more, and it applies before a connection's first request too.
- An unhandled rejection is logged with the URL of the request whose render left it (`Unhandled rejection while rendering <url>`), as in Astro's Node adapter.
- The build writes the manifest and the compressed copies of the client files into one directory, `dist/server/static/`, so `bun compile ./dist/server/entry.mjs --asset dist/client --asset dist/server/static` builds the server into one executable (see the README).
- On Bun 1.5 a page that fails after it started streaming is still logged once through the configured logger, and Bun now also prints the error to stderr on its own, which no option of the adapter or of `Bun.serve` turns off.

## 0.4.0

- Requires Astro 7.5.0 or later.
- `X-Forwarded-Proto: HTTPS` matches a `security.allowedDomains` entry with `port: "443"` as `https` does, following Astro 7.5.0's fix of withastro/astro#18916. Lowercase values decide as before.
- With `streaming: false`, the 500 page rendered for a thrown error is sent whole too, with its `Content-Length` (withastro/astro#18860, fixed in Astro 7.5.0). The adapter needed no change; a test now covers it.
- A build runs from another directory, with `node_modules/` beside it, since Astro 7.5.0 no longer writes the build machine's paths into its manifest.
- Sessions without a driver are kept under `cacheDir`, as with Astro's Node adapter: in `node_modules/.astro/sessions` by default, as before. `astro dev` started from another directory with `--root` keeps them in the project, not in that directory.

## 0.3.0

- Requires Astro 7.4.14 or later, and Bun 1.4.5 or later.
- `security.allowedDomains` matches `Host` and the forwarded headers as Astro 7.4.14 and its Node adapter do: a protocol compares ignoring case, so `X-Forwarded-Proto: HTTPS` counts as `https`, and an empty `protocol` or `port` counts as none. As in Astro 7.4.14, an entry with `port: "443"` does not match `X-Forwarded-Proto: HTTPS` on a host without a port (withastro/astro#18916); lowercase `https`, which proxies send, is unaffected.

## 0.2.1

- `astro preview` fails, exiting 1, when its server cannot listen, for one because another server holds the port; it used to take that other server for its own and exit 0. The server now says when it listens, instead of the preview probing the port.
- Static files in memory are sent without being copied on each request, and each `Accept-Encoding` value is parsed once. Per request, a 100 KB file sent uncompressed takes a tenth of the time it did, a compressed copy a little over half, and a 304 a fifth less.

## 0.2.0

- Requires Astro 7.4.11 or later.
- `security.allowedDomains` matches `Host` and the forwarded headers as Astro 7.4.11 and its Node adapter do: each entry matches protocol, host, and port together. `X-Forwarded-Proto` counts only when an entry allows it for the host in use, `X-Forwarded-Host` without `X-Forwarded-Proto` is matched with the server's protocol, `port: "443"` matches an https host without a port, and a host that is not a plain `hostname[:port]` (percent-encoded, for one) moves the request to localhost.
- A page that fails after it started streaming is logged once through the configured logger (withastro/astro#18625, fixed in Astro). The adapter needed no change; a test now covers it.

## 0.1.1

The code of 0.1.0, published from CI through npm's trusted publishing, so the package now carries provenance. Releases follow a pushed version tag, which sets the version.

## 0.1.0

First release: an Astro 7 adapter that serves on-demand pages with Bun's `Bun.serve`, and the static files beside them from memory.

- Every Astro feature runs inside Astro's `app.render()`: routing, middleware, actions, server islands, sessions, i18n, `src/fetch.ts`.
- Static files are hashed at build time, and text files get Brotli, zstd, and gzip copies; the server sends the smallest copy a client accepts, with ETags and 304s, `immutable` caching for hashed files, and prerendered pages at their clean URLs (`base`, `trailingSlash`, `build.format`). Files other integrations write after the build are listed and compressed too.
- The request URL is kept only for a `Host` listed in `security.allowedDomains`, and `X-Forwarded-For` trusted only behind one. No request path reaches the filesystem, and Bun's development error page is always off.
- `SIGTERM` lets the responses in flight finish, also as a container's PID 1. Event streams outlive the idle timeout, oversized bodies get 413, and a port in use exits 1.
- `astro preview` runs the build on Bun even when the Astro CLI runs on Node, and an app's own `Bun.serve` can compose the adapter's routes and handler with routes and WebSockets of its own.
- No runtime dependencies. Requires Astro 7.4 and Bun 1.4.4 or later.
