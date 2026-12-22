import { join } from "node:path";
import type { AstroConfig } from "astro";
import {
  COMPRESSED_DIR,
  type Encoding,
  hashOf,
  listFiles,
  routesFor,
  STATIC_MANIFEST,
  type StaticFile,
  type StaticManifest,
  SUFFIX,
} from "./static-files.js";

type Serve = (request: Request) => Response;

/** A `Bun.serve` route that answers GET (and HEAD from it) and leaves every other method to `fetch`. */
export type StaticRoute = { GET: Response | Serve };

export interface StaticFiles {
  /** For `Bun.serve`'s `routes`, by each path as a browser writes it. */
  routes: Record<string, StaticRoute>;
  /** The answer for a decoded path the routes did not match as written: another percent-encoding, or a name `routes` cannot hold. */
  find(pathname: string): Serve | undefined;
  /** A prerendered 404 or 500 page, as Astro asks for it: the page alone, unencoded. */
  errorPage(status: "404" | "500"): Response | undefined;
  /** Files on disk the build's manifest did not list, written after it: served, uncompressed. */
  unlisted: number;
}

/** What decides a file's URLs and caching, from the app's manifest. */
export interface Site {
  base: string;
  trailingSlash: AstroConfig["trailingSlash"];
  format: AstroConfig["build"]["format"];
  /** `build.assets`: the directory of hashed files. */
  assets: string;
}

// Hashed build files never change at their URL; any other file is checked against its ETag on each use.
const IMMUTABLE = "public, max-age=31536000, immutable";
const REVALIDATE = "no-cache";

// Players ask for these by range, which Bun answers for a file on disk and not for bytes in memory.
const MEDIA = /^(?:video|audio)\//;

/**
 * Prepares a route for each file in the client directory: the smallest files first into memory, within `budget` bytes counting their compressed copies, the rest, and all video and audio, from disk.
 * The files on disk are the ones served. The build's manifest gives their hashes and compressed copies; a file it does not list, written by a later integration or after the build, is hashed here and served as it is.
 */
export async function loadStatic(
  clientDir: string,
  serverDir: string,
  budget: number,
  site: Site,
): Promise<StaticFiles> {
  const manifestFile = Bun.file(join(serverDir, STATIC_MANIFEST));
  const manifest: StaticManifest = (await manifestFile.exists())
    ? await manifestFile.json()
    : { files: [] };
  const known = new Map(manifest.files.map((file) => [file.path, file]));
  const paths = await listFiles(clientDir);
  let unlisted = 0;
  const files = await Promise.all(
    paths.map(async (path): Promise<StaticFile> => {
      const file = known.get(path);
      if (file !== undefined) return file;
      unlisted++;
      const data = await Bun.file(join(clientDir, path)).bytes();
      return {
        path,
        size: data.length,
        hash: hashOf(data),
        immutable: path.startsWith(`${site.assets}/`),
        encodings: {},
      };
    }),
  );
  const routes = routesFor(paths, site.base, site.trailingSlash, site.format);
  const weight = (file: StaticFile) =>
    Object.values(file.encodings).reduce((sum, size) => sum + size, file.size);
  const inMemory = new Set<StaticFile>();
  let used = 0;
  for (const file of [...files].sort((a, b) => weight(a) - weight(b))) {
    if (MEDIA.test(Bun.file(file.path).type)) continue;
    if (used + weight(file) > budget) break;
    used += weight(file);
    inMemory.add(file);
  }
  const prepared = await Promise.all(
    files.map((file) =>
      prepare(file, clientDir, serverDir, inMemory.has(file)),
    ),
  );
  const byKey: Record<string, StaticRoute> = {};
  const byPath = new Map<string, Serve>();
  for (const route of routes) {
    const serve =
      "file" in route
        ? prepared[route.file]!.serve
        : redirect(encodePath(route.redirect));
    byPath.set(route.url, serve);
    const key = routeKey(route.url);
    if (key !== undefined)
      byKey[key] = {
        GET: "file" in route ? prepared[route.file]!.route : serve,
      };
  }
  const byFile = new Map(files.map((file, i) => [file.path, prepared[i]!]));
  return {
    routes: byKey,
    find(pathname) {
      if (!pathname.includes("%")) return byPath.get(pathname);
      try {
        return byPath.get(decodeURIComponent(pathname));
      } catch {
        return undefined;
      }
    },
    errorPage: (status) =>
      (
        byFile.get(`${status}.html`) ?? byFile.get(`${status}/index.html`)
      )?.plain(),
    unlisted,
  };
}

interface Variant {
  encoding: Encoding | undefined;
  size: number;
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
) {
  const sources: [Encoding | undefined, string, number][] = [
    [undefined, join(clientDir, file.path), file.size],
    ...(Object.entries(file.encodings) as [Encoding, number][]).map(
      ([encoding, size]): [Encoding, string, number] => [
        encoding,
        join(serverDir, COMPRESSED_DIR, file.path + SUFFIX[encoding]),
        size,
      ],
    ),
  ];
  const variants = await Promise.all(
    sources.map(async ([encoding, path, size]): Promise<Variant> => ({
      encoding,
      size,
      etag: `"${file.hash}${encoding === undefined ? "" : `-${encoding}`}"`,
      body: inMemory
        ? new Blob([await Bun.file(path).bytes()])
        : Bun.file(path),
    })),
  );
  const identity = variants[0]!;
  // Smallest first, as `choose` takes them. A copy is kept only when it is smaller than the file, which stays last.
  variants.sort((a, b) => a.size - b.size);
  const serve: Serve = (request) => {
    // A range is of the file itself, never of a compressed copy.
    const variant = request.headers.has("range")
      ? identity
      : choose(request.headers.get("accept-encoding"), variants);
    const ok = (variant.ok ??= answer(file, variant));
    const tags = request.headers.get("if-none-match");
    return tags !== null && etagMatches(tags, variant.etag)
      ? new Response(null, { status: 304, headers: ok.headers })
      : ok.clone();
  };
  return {
    serve,
    // A file in memory with nothing to choose is a static response: Bun answers it, its 304, and HEAD without running JavaScript.
    route: variants.length === 1 && inMemory ? answer(file, identity) : serve,
    plain: () =>
      new Response(identity.body, {
        headers: { "Content-Type": Bun.file(file.path).type },
      }),
  };
}

/** The 200 with one variant of a file. */
function answer(file: StaticFile, variant: Variant): Response {
  const headers: Record<string, string> = {
    "Content-Type": Bun.file(file.path).type,
    "Cache-Control": file.immutable ? IMMUTABLE : REVALIDATE,
    ETag: variant.etag,
  };
  if (Object.keys(file.encodings).length > 0) headers.Vary = "Accept-Encoding";
  if (variant.encoding !== undefined)
    headers["Content-Encoding"] = variant.encoding;
  return new Response(variant.body, { headers });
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

function acceptance(header: string): (encoding: Encoding) => boolean {
  let accepts = acceptances.get(header);
  if (accepts === undefined) {
    accepts = parseAcceptEncoding(header);
    if (acceptances.size < 64) acceptances.set(header, accepts);
  }
  return accepts;
}

/** Whether an Accept-Encoding header takes an encoding: listed (or `*`) with a q-value above 0. */
function parseAcceptEncoding(header: string): (encoding: Encoding) => boolean {
  const weights = new Map<string, number>();
  for (const part of header.toLowerCase().split(",")) {
    const [name = "", ...parameters] = part
      .split(";")
      .map((piece) => piece.trim());
    const q = parameters.find((parameter) => parameter.startsWith("q="));
    weights.set(name, q === undefined ? 1 : Number(q.slice(2)) || 0);
  }
  const any = weights.get("*") ?? 0;
  return (encoding) => (weights.get(encoding) ?? any) > 0;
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
 * The `routes` key for a decoded URL path. None for a path Bun would read as a pattern: a segment that starts with `:` is a parameter and `*` a wildcard, so that file is answered through `find`.
 */
export function routeKey(url: string): string | undefined {
  const key = encodePath(url);
  return key.includes("*") || key.includes("/:") ? undefined : key;
}

/** A decoded URL path with each segment percent-encoded as a browser sends it. */
function encodePath(url: string): string {
  return url
    .split("/")
    .map((segment) =>
      encodeURIComponent(segment).replace(
        /%(?:24|26|2B|2C|3A|3B|3D|40|5B|5D|5E|7C)/g,
        decodeURIComponent,
      ),
    )
    .join("/");
}
