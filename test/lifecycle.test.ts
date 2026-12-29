import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { build, launch, run, type Running, start, until } from "./helpers.js";

// Signals reach a process's handlers on Linux and macOS; on Windows a kill ends the process at once.
const signals = process.platform !== "win32";

let root: string;
let server: Running;

beforeAll(async () => {
  root = await build("lifecycle");
  server = await start(root);
}, 120_000);

afterAll(() => server.stop());

/** The whole body, or `cut` when the connection ends first. */
const read = (url: string) =>
  fetch(url)
    .then((response) => response.text())
    .catch(() => "cut");

describe("limits", () => {
  test("a body over maxRequestBodySize gets 413 before the app runs", async () => {
    const post = (size: number) =>
      fetch(`${server.origin}/echo`, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: new Uint8Array(size),
      });
    const small = await post(1024);
    expect(await small.text()).toBe("1024");
    expect((await post(1025)).status).toBe(413);
  });
});

describe("requests and errors", () => {
  test("a client that leaves aborts its request's signal", async () => {
    const before = await (await fetch(`${server.origin}/aborted`)).text();
    const leaving = new AbortController();
    const response = await fetch(`${server.origin}/hang`, {
      signal: leaving.signal,
    });
    await response.body!.getReader().read();
    leaving.abort();
    await until(
      async () =>
        (await (await fetch(`${server.origin}/aborted`)).text()) ===
        String(Number(before) + 1),
    );
  });

  test("a HEAD that Astro answers from an endpoint's GET aborts the request's signal, so what the GET started stops", async () => {
    const before = await read(`${server.origin}/aborted`);
    const head = await fetch(`${server.origin}/hang`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await read(`${server.origin}/aborted`)).toBe(
      String(Number(before) + 1),
    );
  });

  test("an unhandled rejection is logged with the request it came from, and the server keeps answering", async () => {
    expect(await (await fetch(`${server.origin}/reject`)).text()).toBe(
      "answered",
    );
    await until(() => server.log().includes("rejected on purpose"));
    // The URL as Astro renders it: on localhost, since no host is allowed.
    expect(server.log()).toContain(
      `Unhandled rejection while rendering http://localhost:${server.port}/reject`,
    );
    expect(await read(`${server.origin}/slow?ms=0`)).toBe("done after 0 ms");
  });

  test("a rejection from a component rendered while the page streams names its request too", async () => {
    expect(await read(`${server.origin}/reject-later`)).toContain(
      "rendered later",
    );
    await until(() => server.log().includes("rejected while streaming"));
    expect(server.log()).toContain(
      `Unhandled rejection while rendering http://localhost:${server.port}/reject-later`,
    );
  });

  test("sessions work with no driver configured, kept under the server's working directory", async () => {
    const first = await fetch(`${server.origin}/visits`);
    expect(await first.text()).toBe("1");
    const cookie = first.headers
      .getSetCookie()
      .map((value) => value.split(";", 1)[0])
      .join("; ");
    const second = await fetch(`${server.origin}/visits`, {
      headers: { Cookie: cookie },
    });
    expect(await second.text()).toBe("2");
    expect(existsSync(join(root, "node_modules/.astro/sessions"))).toBe(true);
  });

  test("page modules load at startup, before the server listens", () => {
    const log = server.log();
    expect(log).toContain("page module loaded");
    expect(log.indexOf("page module loaded")).toBeLessThan(
      log.indexOf("listening on"),
    );
  });

  test("a rejection a page module leaves as it loads is logged, and the server starts all the same", async () => {
    expect(server.log()).toContain("Unhandled rejection\n");
    expect(server.log()).toContain("rejected while loading");
    expect(await read(`${server.origin}/slow?ms=0`)).toBe("done after 0 ms");
  });

  test("in an app's own Bun.serve too, a rejection a page leaves, as it loads or on a request, is logged and ends nothing", async () => {
    const own = await start(root, {}, join(import.meta.dir, "own-server.ts"));
    try {
      expect(own.log()).toContain("rejected while loading");
      expect(await read(`${own.origin}/reject`)).toBe("answered");
      await until(() => own.log().includes("rejected on purpose"));
      expect(own.log()).toContain(
        `Unhandled rejection while rendering http://localhost:${own.port}/reject`,
      );
      expect(await read(`${own.origin}/slow?ms=0`)).toBe("done after 0 ms");
    } finally {
      await own.stop();
    }
  });

  test("an app whose start fails in a promise nothing awaits exits 1", async () => {
    const app = run(
      [
        process.execPath,
        "-e",
        'import("./dist/server/entry.mjs").then(() => { throw new Error("no database"); });',
      ],
      root,
      { ASTRO_BUN_AUTOSTART: "disabled" },
    );
    expect(await app.exited).toBe(1);
    await until(() => app.log().includes("Error: no database"));
  });
});

/** A server of its own, once it is answering a request that takes `ms`. */
async function answering(ms: number) {
  const draining = await start(root);
  const response = read(`${draining.origin}/slow?ms=${ms}`);
  await until(() => draining.log().includes(`answering in ${ms} ms`));
  return { draining, response };
}

// At the same time: each waits, on a request or a server of its own.
describe.concurrent("timeouts, startup, and shutdown", () => {
  test("an event stream quiet past the idle timeout stays open; any other body is cut", async () => {
    const [events, quiet] = await Promise.all([
      read(`${server.origin}/events`),
      read(`${server.origin}/quiet`),
    ]);
    expect(events).toBe("data: first\n\ndata: second\n\n");
    expect(quiet).toBe("cut");
  }, 15_000);

  test("an empty PORT counts as none: the server takes the port of the Astro config", async () => {
    const launched = launch(root, { PORT: "" });
    // It listens on Astro's default port, or says that another server holds it.
    await until(() => launched.log().includes("127.0.0.1:4321"));
    launched.signal("SIGKILL");
    await launched.exited;
  });

  test("a page whose module fails to load is logged, and only its requests fail", async () => {
    expect(server.log()).toContain("Could not load a page");
    expect(server.log()).toContain("failed while loading");
    const response = await fetch(`${server.origin}/fails-to-load`);
    expect(response.status).toBe(500);
  });

  test.skipIf(!signals)(
    "SIGTERM waits for the background work a cache provider handed over, then for the log to close",
    async () => {
      const draining = await start(root);
      await read(`${draining.origin}/quick`);
      draining.signal("SIGTERM");
      expect(await draining.exited).toBe(0);
      await until(() => draining.log().includes("log closed"));
      expect(draining.log()).toContain("written after the response");
    },
  );

  test.skipIf(!signals)(
    "SIGTERM while a page module still loads exits 0 at once",
    async () => {
      const loading = launch(root, { SLOW_LOAD: "60000" });
      await until(() => loading.log().includes("page module loaded"));
      loading.signal("SIGTERM");
      expect(await loading.exited).toBe(0);
    },
  );

  test("a server whose port is taken exits 1 and says why, once the log closes", async () => {
    const second = launch(root, { PORT: String(server.port) });
    expect(await second.exited).toBe(1);
    await until(() => second.log().includes("log closed"));
    expect(second.log()).toContain("Could not listen");
  });

  test.skipIf(!signals)(
    "SIGTERM lets a response in flight finish, then exits 0",
    async () => {
      const { draining, response } = await answering(700);
      draining.signal("SIGTERM");
      expect(await response).toBe("done after 700 ms");
      expect(await draining.exited).toBe(0);
    },
  );

  test.skipIf(!signals)(
    "a response slower than shutdownTimeout is cut, and the process still exits",
    async () => {
      const draining = await start(root);
      // An event stream: the idle timeout, which cuts any other quiet response, leaves it open.
      const response = await fetch(`${draining.origin}/events`);
      const signalled = Date.now();
      draining.signal("SIGTERM");
      await expect(response.text()).rejects.toThrow();
      expect(await draining.exited).toBe(0);
      expect(Date.now() - signalled).toBeLessThan(4000);
    },
    10_000,
  );

  test.skipIf(!signals)(
    "a signal sent twice at once, as `bun run` does, still lets the response finish",
    async () => {
      const { draining, response } = await answering(700);
      draining.signal("SIGTERM");
      await Bun.sleep(5);
      draining.signal("SIGTERM");
      expect(await response).toBe("done after 700 ms");
      expect(await draining.exited).toBe(0);
    },
  );

  test.skipIf(!signals)("a second signal exits at once, with 1", async () => {
    const { draining } = await answering(5000);
    draining.signal("SIGTERM");
    await Bun.sleep(800);
    draining.signal("SIGTERM");
    expect(await draining.exited).toBe(1);
  });
});
