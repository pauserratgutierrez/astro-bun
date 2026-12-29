import { defineConfig } from "astro/config";
import bun from "../../../dist/index.js";

export default defineConfig({
  output: "server",
  logger: { entrypoint: new URL("./src/logger.ts", import.meta.url) },
  cache: {
    provider: { entrypoint: new URL("./src/cache.ts", import.meta.url) },
  },
  // Bun closes a connection quiet for N to N + 4 s: 2 cuts one within 6 s.
  adapter: bun({
    idleTimeout: 2,
    maxRequestBodySize: 1024,
    shutdownTimeout: 1500,
  }),
});
