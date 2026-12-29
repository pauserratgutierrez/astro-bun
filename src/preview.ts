// `astro preview` imports this module into the Astro CLI's process, on Node or Bun: node:* only. It runs the built server on Bun beside it.
import { fork } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import type { CreatePreviewServer } from "astro";

const createPreviewServer: CreatePreviewServer = async ({
  serverEntrypoint,
  host,
  port,
  root,
}) => {
  // As Astro's Node adapter: a host the CLI did not name (`--host` alone) is every interface.
  const hostname = process.env.HOST ?? host ?? "0.0.0.0";
  const child = fork(
    new URL("./preview-child.js", import.meta.url),
    [fileURLToPath(serverEntrypoint)],
    {
      cwd: root,
      env: { ...process.env, HOST: hostname, PORT: String(port) },
      execPath: process.versions.bun === undefined ? "bun" : process.execPath,
      execArgv: [],
    },
  );
  // Rejects when Bun does not start, and when the server fails, before it listens or after.
  const closed = once(child, "exit").then(([code, signal]) => {
    if (code !== 0 && !child.killed)
      throw new Error(`The server exited with ${code ?? signal}`);
  });
  // The server's first message says that it listens.
  await Promise.race([once(child, "message"), closed]).catch((error) => {
    throw error.code === "ENOENT"
      ? new Error(
          "astro preview runs the built server on Bun, which is not installed or not on PATH: https://bun.com",
        )
      : error;
  });
  return {
    host: hostname,
    port,
    closed: () => closed,
    async stop() {
      child.kill();
      await closed;
    },
  };
};

export default createPreviewServer;
