import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SSRManifest } from "astro";
import {
  COMPRESSED_DIR,
  type Encoding,
  hashOf,
  listFiles,
  STATIC_MANIFEST,
  type StaticFile,
} from "./static-files.js";

type Serve = (request: Request) => Response;

/** What a path answers with. */
interface Answer {
  serve: Serve;
  /** A file in memory with nothing to choose is a static response: Bun answers it, its 304, and HEAD without running JavaScript. */
  route?: Response;
}

export interface StaticFiles {
  /** For `Bun.serve`'s `routes`, by each path as a browser writes it: each answers GET (and HEAD from it) and leaves every other method to `fetch`. */
  routes: Record<string, { GET: Response | Serve }>;
  /** The answer for a path the routes did not match as written: another percent-encoding, repeated slashes, or a name `routes` cannot hold. */
  find(path: string): Serve | undefined;
  /** Files on disk the build's manifest did not list as they are, written after it: served, uncompressed. */
  unlisted: number;
}

// Hashed build files never change at their URL; any other file is checked against its ETag on each use.
const IMMUTABLE = "public, max-age=31536000, immutable";
const REVALIDATE = "no-cache";

// What a page loads whole. The rest (video, audio, PDFs, archives, map tiles) is asked for by range, which Bun answers for a file on disk and not for bytes in memory.
const WHOLE = /^(?:text|image|font|model)\/|[/+](?:json|xml|wasm)\b/;

/**
 * Prepares a route for each file in the client directory: the smallest files a page loads whole into memory first, within `budget` bytes counting their compressed copies, and the rest from disk.
 * The files on disk are the ones served. The build's manifest gives their hashes and compressed copies; a file it does not list, or lists with another size, was written after it: it is hashed here and served as it is.
 */
export async function loadStatic(
  app: SSRManifest,
  budget: number,
): Promise<StaticFiles> {
  const clientDir = fileURLToPath(app.buildClientDir);
  const serverDir = fileURLToPath(app.buildServerDir);
  const manifest = Bun.file(join(serverDir, STATIC_MANIFEST));
  const listed: StaticFile[] = (await manifest.exists())
    ? await manifest.json()
    : [];
  const known = new Map(listed.map((file) => [file.path, file]));
  const paths = await listFiles(clientDir);
  let unlisted = 0;
  const files = await Promise.all(
    paths.map(async (path): Promise<StaticFile> => {
      const file = known.get(path);
      const onDisk = Bun.file(join(clientDir, path));
      if (file?.size === onDisk.size) return file;
      unlisted++;
      return {
        path,
        size: onDisk.size,
        // Whole: a stream each for thousands of files at once would run out of file descriptors.
        hash: await hashOf([await onDisk.bytes()]),
        encodings: {},
      };
    }),
  );
  const weight = ({ size, encodings }: StaticFile) =>
    size + (encodings.br ?? 0) + (encodings.gzip ?? 0);
  const inMemory = new Set<StaticFile>();
  let used = 0;
  for (const file of files.toSorted((a, b) => weight(a) - weight(b))) {
    if (!WHOLE.test(Bun.file(file.path).type)) continue;
    if ((used += weight(file)) > budget) break;
    inMemory.add(file);
  }
  const prepared = await Promise.all(
    files.map((file) =>
      prepare(file, clientDir, serverDir, inMemory.has(file), app.assetsDir),
    ),
  );
  const routes: StaticFiles["routes"] = {};
  const byPath = new Map<string, Serve>();
  for (const [url, target] of routesFor(
    paths,
    // Decoded, as the files' paths are.
    decodeURIComponent(app.base).replace(/\/$/, ""),
    app.trailingSlash,
    app.buildFormat,
  )) {
    const { serve, route }: Answer =
      typeof target === "number"
        ? prepared[target]!
        : { serve: redirect(encodePath(target)) };
    byPath.set(url, serve);
    const key = routeKey(url);
    if (key !== undefined) routes[key] = { GET: route ?? serve };
  }
  return {
    routes,
    find(path) {
      try {
        if (path.includes("%")) path = decodeURIComponent(path);
      } catch {
        return undefined;
      }
      // Repeated slashes count as one, as where Astro matches its routes, which redirects the trailing ones.
      if (path.includes("//")) path = path.replace(/\/{2,}(?!$)/g, "/");
      return byPath.get(path);
    },
    unlisted,
  };
}

interface Variant {
  encoding: Encoding | undefined;
  etag: string;
  /** The bytes in memory, or the file on disk. A Blob: a Response shares it, but copies a Uint8Array. */
  body: Blob;
  /** The 200 with it, made by the first request for it, since most copies are never asked for. Each request gets a clone, which shares the bytes and costs less than a new Response with its headers. */
  ok?: Response;
}

async function prepare(
  file: StaticFile,
  clientDir: string,
  serverDir: string,
  inMemory: boolean,
  assetsDir: string,
): Promise<Answer> {
  // Smallest first, as `choose` takes them. A copy is kept only when it is smaller than the file, which goes last.
  const encodings = (Object.entries(file.encodings) as [Encoding, number][])
    .sort(([, a], [, b]) => a - b)
    .map(([encoding]) => encoding);
  const variants = await Promise.all(
    [...encodings, undefined].map(async (encoding): Promise<Variant> => {
      const body = Bun.file(
        encoding === undefined
          ? join(clientDir, file.path)
          : join(serverDir, COMPRESSED_DIR, encoding, file.path),
      );
      return {
        encoding,
        // Not `-gzip`: Caddy's `encode` strips that suffix, its own, from If-None-Match.
        etag: `"${file.hash}${encoding === undefined ? "" : `.${encoding}`}"`,
        // An executable from `bun compile` holds the files it embeds in memory already.
        body:
          inMemory && !Bun.isStandaloneExecutable
            ? new Blob([await body.bytes()])
            : body,
      };
    }),
  );
  const identity = variants[variants.length - 1]!;
  const answer = ({ encoding, etag, body }: Variant) =>
    new Response(body, {
      headers: {
        // Bun leaves the charset out of some text, such as Markdown, which a browser then reads as windows-1252.
        "Content-Type": Bun.file(file.path).type.replace(
          /^text\/[^;]+$/,
          "$&;charset=utf-8",
        ),
        "Cache-Control": file.path.startsWith(`${assetsDir}/`)
          ? IMMUTABLE
          : REVALIDATE,
        ETag: etag,
        ...(variants.length > 1 && { Vary: "Accept-Encoding" }),
        ...(encoding && { "Content-Encoding": encoding }),
      },
    });
  const serve: Serve = (request) => {
    // A range is of the file itself, never of a compressed copy.
    const variant = request.headers.has("range")
      ? identity
      : choose(request.headers.get("accept-encoding"), variants);
    const ok = (variant.ok ??= answer(variant));
    const tags = request.headers.get("if-none-match");
    return tags !== null && etagMatches(tags, variant.etag)
      ? new Response(null, { status: 304, headers: ok.headers })
      : ok.clone();
  };
  return {
    serve,
    route: variants.length === 1 && inMemory ? answer(identity) : undefined,
  };
}

function redirect(location: string): Serve {
  return (request) => {
    const query = request.url.indexOf("?");
    return new Response(null, {
      status: 301,
      headers: {
        Location: query === -1 ? location : location + request.url.slice(query),
      },
    });
  };
}

/** The variant to send, from the smallest to the file itself: the first compressed copy the client accepts, else the file. */
export function choose<T extends { encoding: Encoding | undefined }>(
  acceptEncoding: string | null,
  variants: readonly T[],
): T {
  const file = variants[variants.length - 1]!;
  if (acceptEncoding === null || variants.length === 1) return file;
  const accepts = acceptance(acceptEncoding);
  return variants.find(({ encoding }) => encoding && accepts(encoding)) ?? file;
}

// A server sees few Accept-Encoding values, about one per browser: each is parsed once. The bound keeps a client that makes them up from growing it.
const acceptances = new Map<string, (encoding: Encoding) => boolean>();

/** Whether an Accept-Encoding header takes an encoding: listed (or `*`) with a q-value above 0. */
function acceptance(header: string): (encoding: Encoding) => boolean {
  let accepts = acceptances.get(header);
  if (accepts !== undefined) return accepts;
  const weights = new Map<string, number>();
  for (const part of header.toLowerCase().split(",")) {
    const [name = "", ...parameters] = part
      .split(";")
      .map((piece) => piece.trim());
    const q = parameters.find((parameter) => parameter.startsWith("q="));
    weights.set(name, q === undefined ? 1 : Number(q.slice(2)) || 0);
  }
  const any = weights.get("*") ?? 0;
  accepts = (encoding) => (weights.get(encoding) ?? any) > 0;
  if (acceptances.size < 64) acceptances.set(header, accepts);
  return accepts;
}

/** Whether If-None-Match names the tag: `*`, or an entry equal to it with any `W/` ignored. */
export function etagMatches(header: string, etag: string): boolean {
  for (const entry of header.split(",")) {
    const tag = entry.trim();
    if (tag === "*" || (tag.startsWith("W/") ? tag.slice(2) : tag) === etag)
      return true;
  }
  return false;
}

/**
 * The URL paths the files answer, decoded and with `prefix`, the base without its trailing slash. Each has the index of its file or the path it redirects to: each file at its own path, and each page also at its clean URL, with the other form of its trailing slash redirected (or answered too, for `ignore`), as `trailingSlash` and `build.format` say.
 * A file's own path wins over a page's clean URL, and both over a redirect.
 */
export function routesFor(
  paths: readonly string[],
  prefix: string,
  trailingSlash: SSRManifest["trailingSlash"],
  format: SSRManifest["buildFormat"],
): Map<string, number | string> {
  // What a page's file adds to its URL: `/about` for about/index.html, or for about.html in the file and preserve formats.
  const ending =
    format === "directory" ? /\/index\.html$/ : /(?:\/index)?\.html$/;
  const routes = new Map<string, number | string>();
  const add = (url: string, target: number | string) => {
    if (!routes.has(url)) routes.set(url, target);
  };
  paths.forEach((path, file) => add(`${prefix}/${path}`, file));
  paths.forEach((path, file) => {
    const url = `${prefix}/${path}`;
    const page = url.replace(ending, "");
    if (page === url) return;
    if (page === "") return add("/", file);
    const [own, other] =
      trailingSlash === "always" ? [`${page}/`, page] : [page, `${page}/`];
    add(own, file);
    add(other, trailingSlash === "ignore" ? file : own);
  });
  return routes;
}

/**
 * The `routes` key for a decoded URL path. None for a path Bun would read as a pattern: a segment that starts with `:` is a parameter and `*` a wildcard, so that file is answered through `find`.
 */
export function routeKey(url: string): string | undefined {
  const key = encodePath(url);
  return key.includes("*") || key.includes("/:") ? undefined : key;
}

/** A decoded URL path percent-encoded as a browser sends it: as `encodeURI` does, but `?` and `#` too, and not `[`, `]`, `^`, or `|`. */
function encodePath(url: string): string {
  return encodeURI(url)
    .replace(/[?#]/g, encodeURIComponent)
    .replace(/%(?:5B|5D|5E|7C)/g, decodeURIComponent);
}
