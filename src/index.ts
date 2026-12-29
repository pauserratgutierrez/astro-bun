import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { AstroConfig, AstroIntegration } from "astro";
import { sessionDrivers } from "astro/config";
import type runtimeConfig from "virtual:astro-bun:config";
import type { Plugin } from "vite";
import { writeStaticManifest } from "./static-build.js";

export interface Options {
  /**
   * Whether the build writes Brotli and gzip copies of text files, at their highest levels, for the server to send to the clients that accept them.
   * @default true
   */
  precompress?: boolean;
  /**
   * Bytes of static files, compressed copies included, the server keeps in memory, smallest files first, or `Infinity`. The rest, and what no page loads whole (video, audio, PDFs, archives), are read from disk on each request.
   * @default 64 MiB
   */
  staticMemoryBudget?: number;
  /**
   * Seconds a connection may go without a byte either way before Bun closes it, which it does within 4 s more, from 0 (never) to 255. Keep it above the time a reverse proxy keeps a quiet connection to the server (2 minutes in Caddy), or a POST can meet one that is closing. Bun's own default, 10, also resets a render slower than that to its first byte. Event streams are exempt.
   * @default 125
   */
  idleTimeout?: number;
  /**
   * The largest request body, in bytes, or `Infinity`: past it Bun answers 413, before the app runs when the body declares its length.
   * @default Bun's, 128 MiB
   */
  maxRequestBodySize?: number;
  /**
   * Milliseconds a shutdown may take, or `Infinity`: it waits for the responses in flight, closing their connections at the end of this time, then for their background work and the log's last lines.
   * @default 8000
   */
  shutdownTimeout?: number;
  /**
   * Whether a page is sent as it renders. Off, each page is sent whole.
   * @default true
   */
  streaming?: boolean;
  /**
   * Whether the server loads every page's module at startup, so no page waits for it on its first request.
   * @default true
   */
  preload?: boolean;
}

const NAME = "@pauserratgutierrez/astro-bun";
const CONFIG_ID = "virtual:astro-bun:config";
const RESOLVED_CONFIG_ID = `\0${CONFIG_ID}`;
// The Vite environments that bundle server code, the adapter's runtime among it.
const SERVER_ENVIRONMENTS = new Set(["ssr", "prerender", "astro"]);

export default function bun(options: Options = {}): AstroIntegration {
  let config: AstroConfig;
  return {
    name: NAME,
    hooks: {
      "astro:config:setup": ({ config: initial, command, updateConfig }) => {
        const { session } = initial;
        // The driver resolves a relative path in its working directory: `astro dev`, which `--root` can start elsewhere, takes the absolute path, and a build the path from the project, so the bundle holds none from the build machine.
        const sessions = fileURLToPath(new URL("sessions", initial.cacheDir));
        updateConfig({
          // Sessions work with no driver configured, on files under `cacheDir`, as with Astro's Node adapter; `session: false` keeps them off.
          ...(session !== false && !session?.driver
            ? {
                session: {
                  ...session,
                  driver: sessionDrivers.fsLite({
                    base:
                      command === "dev"
                        ? sessions
                        : relative(
                            fileURLToPath(initial.root),
                            sessions,
                          ).replaceAll("\\", "/"),
                  }),
                },
              }
            : {}),
          // A redirect stays a route the server answers, not an HTML file with a meta refresh.
          build: { redirects: false },
          // The endpoint that reads local images from disk, not the generic one that fetches them from the server itself.
          image: {
            endpoint: {
              route: initial.image.endpoint.route ?? "_image",
              entrypoint:
                initial.image.endpoint.entrypoint ??
                (command === "dev"
                  ? "astro/assets/endpoint/dev"
                  : "astro/assets/endpoint/node"),
            },
          },
          vite: { plugins: [configPlugin(() => runtime(config, options))] },
          // Astro puts the adapter first, and an integration added here last: its build:done sees the files every other integration writes then.
          integrations: [
            staticFiles(() => config, options.precompress ?? true),
          ],
        });
      },
      "astro:config:done": ({ config: resolved, setAdapter }) => {
        config = resolved;
        setAdapter({
          name: NAME,
          entrypointResolution: "auto",
          serverEntrypoint: new URL("./server.js", import.meta.url),
          // A path: Astro resolves it with require.resolve, which takes no file URL.
          previewEntrypoint: fileURLToPath(
            new URL("./preview.js", import.meta.url),
          ),
          adapterFeatures: { buildOutput: "server", middlewareMode: "classic" },
          supportedAstroFeatures: {
            serverOutput: "stable",
            hybridOutput: "stable",
            staticOutput: "stable",
            envGetSecret: "stable",
            sharpImageService: "stable",
          },
        });
      },
    },
  };
}

/** Lists, hashes, and compresses the client files once the build has written them all. */
function staticFiles(
  config: () => AstroConfig,
  precompress: boolean,
): AstroIntegration {
  return {
    name: `${NAME}/static-files`,
    hooks: {
      "astro:build:done": async ({ dir, logger }) => {
        const files = await writeStaticManifest(
          dir,
          config().build.server,
          precompress,
        );
        const copies = files.reduce(
          (sum, file) => sum + Object.keys(file.encodings).length,
          0,
        );
        logger.info(`${files.length} files, ${copies} compressed copies`);
      },
    },
  };
}

/** The values the server reads, resolved when the build loads them: by then every integration has set the config. */
function runtime(config: AstroConfig, options: Options): typeof runtimeConfig {
  return {
    host: config.server.host,
    port: config.server.port,
    idleTimeout: options.idleTimeout ?? 125,
    maxRequestBodySize: options.maxRequestBodySize,
    shutdownTimeout: options.shutdownTimeout ?? 8000,
    staticMemoryBudget: options.staticMemoryBudget ?? 64 * 1024 * 1024,
    preload: options.preload ?? true,
    streaming: options.streaming ?? true,
  };
}

/** Serves `virtual:astro-bun:config`, and keeps the adapter in the server bundle so that import resolves. */
function configPlugin(read: () => typeof runtimeConfig): Plugin {
  return {
    name: CONFIG_ID,
    configEnvironment(name) {
      if (SERVER_ENVIRONMENTS.has(name))
        return { resolve: { noExternal: [NAME] } };
    },
    resolveId: {
      filter: { id: new RegExp(`^${CONFIG_ID}$`) },
      handler: () => RESOLVED_CONFIG_ID,
    },
    load: {
      filter: { id: new RegExp(`^${RESOLVED_CONFIG_ID}$`) },
      // JSON writes Infinity, an option with no limit, as null.
      handler: () =>
        `export default ${JSON.stringify(read(), (_, value) => (value === Infinity ? Number.MAX_SAFE_INTEGER : value))};`,
    },
  };
}
