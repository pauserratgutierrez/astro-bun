import { defineConfig } from "astro/config";
import bun from "../../../dist/index.js";

export default defineConfig({
  output: "server",
  base: "/gu%C3%ADa",
  trailingSlash: "never",
  build: { format: "file" },
  adapter: bun(),
});
