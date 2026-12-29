// Runs in the Astro CLI, on Node or Bun: node:* only.
import { createReadStream } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import zlib from "node:zlib";
import {
  COMPRESSED_DIR,
  type Encoding,
  hashOf,
  listFiles,
  STATIC_MANIFEST,
  type StaticFile,
} from "./static-files.js";

// Formats that compress well; most images, woff2, and video are compressed already.
const COMPRESSIBLE =
  /\.(?:html?|css|[cm]?js|(?:geo)?json|map|svg|xml|txt|md|csv|vtt|webmanifest|wasm|ttf|otf|eot|ico)$/i;
// Below this a compressed copy saves less than a packet.
const MIN_SIZE = 512;
// A copy is kept only when it is at most this share of the file.
const MAX_RATIO = 0.9;
// Files compressed at once; zlib runs each on libuv's thread pool.
const CONCURRENCY = 8;

const gzip = promisify(zlib.gzip);

// Each at its highest level, Brotli's default: a file is compressed once, at build time. No zstd: a browser that takes it takes Brotli, whose copy is smaller.
const COMPRESS: Record<Encoding, (data: Buffer) => Promise<Buffer>> = {
  br: promisify(zlib.brotliCompress),
  gzip: (data) => gzip(data, { level: zlib.constants.Z_BEST_COMPRESSION }),
};

/** Hashes the client files, compresses the text ones into the server directory, and writes the manifest the server reads at startup. */
export async function writeStaticManifest(
  clientDir: URL,
  serverDir: URL,
  precompress: boolean,
): Promise<StaticFile[]> {
  const client = fileURLToPath(clientDir);
  const server = fileURLToPath(serverDir);
  const paths = await listFiles(client);
  const files: StaticFile[] = [];
  let next = 0;
  const work = async () => {
    while (next < paths.length) {
      const index = next++;
      const path = paths[index]!;
      const file = join(client, path);
      // Only a file to compress is read whole: several videos at once would fill the memory, and Node reads none over 2 GiB.
      const data =
        precompress && COMPRESSIBLE.test(path)
          ? await readFile(file)
          : undefined;
      files[index] = {
        path,
        size: (await stat(file)).size,
        hash: await hashOf(data ? [data] : createReadStream(file)),
        encodings: data
          ? await compress(data, path, join(server, COMPRESSED_DIR))
          : {},
      };
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, work));
  const manifest = join(server, STATIC_MANIFEST);
  await mkdir(dirname(manifest), { recursive: true });
  await writeFile(manifest, JSON.stringify(files));
  return files;
}

/** Writes a file's copy in each encoding worth keeping, and returns their sizes. */
async function compress(
  data: Buffer,
  path: string,
  dir: string,
): Promise<Partial<Record<Encoding, number>>> {
  if (data.length < MIN_SIZE) return {};
  const kept: Partial<Record<Encoding, number>> = {};
  // One after the other, so the manifest lists them in the same order in every build.
  for (const encoding of Object.keys(COMPRESS) as Encoding[]) {
    const compressed = await COMPRESS[encoding](data);
    if (compressed.length > data.length * MAX_RATIO) continue;
    const copy = join(dir, encoding, path);
    await mkdir(dirname(copy), { recursive: true });
    await writeFile(copy, compressed);
    kept[encoding] = compressed.length;
  }
  return kept;
}
