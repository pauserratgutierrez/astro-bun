import { defineConfig } from "astro/config";
import bun from "../../../dist/index.js";

export default defineConfig({
  output: "server",
  // Bun closes a connection quiet for N to N + 4 s: 2 cuts one within 6 s.
  adapter: bun({
    idleTimeout: 2,
    maxRequestBodySize: 1024,
    shutdownTimeout: 1500,
  }),
});
