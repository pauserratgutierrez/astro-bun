// What the build and the server share about the client files. The build runs on Node or Bun: node:* only.
import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join, sep } from "node:path";

// What the build writes for the server to read at startup, inside the server directory: in one directory, so `bun compile` embeds it with one `--asset`.
/** The manifest of the client files: a `StaticFile` for each. */
export const STATIC_MANIFEST = "static/manifest.json";
/** The compressed copies of the client files, in a directory for each encoding: a copy keeps its file's name, which Bun sends in `Content-Disposition` for some types. */
export const COMPRESSED_DIR = "static/compressed";

export type Encoding = "br" | "gzip";

export interface StaticFile {
  /** Its path in the client directory, with `/` separators. */
  path: string;
  size: number;
  /** A hash of its bytes, the base of its ETags. */
  hash: string;
  /** The size of each compressed copy kept. */
  encodings: Partial<Record<Encoding, number>>;
}

/** The hash of a file's bytes, whole or in chunks. */
export async function hashOf(
  chunks: Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of chunks) hash.update(chunk);
  return hash.digest("base64url").slice(0, 16);
}

/** The client files by their path there, with `/` separators. Dotfiles are left out, except under `.well-known/`. */
export async function listFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, {
    recursive: true,
    withFileTypes: true,
  }).catch((error) => {
    // No files: Astro leaves the directory empty then, and `bun compile` embeds no empty one.
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const start = join(root, "/").length;
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) =>
      join(entry.parentPath, entry.name).slice(start).replaceAll(sep, "/"),
    )
    .filter((path) => !/^\.(?!well-known\/)|\/\./.test(path))
    .sort();
}
