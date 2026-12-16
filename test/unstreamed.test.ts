import { afterAll, beforeAll, expect, test } from "bun:test";
import { build, start, type Running } from "./helpers.js";

let server: Running;

beforeAll(async () => {
  server = await start(await build("unstreamed"));
}, 120_000);

afterAll(() => server.stop());

/** A response sent whole has a Content-Length, and it is the body's; a streamed one has none. */
async function whole(path: string) {
  const response = await fetch(`${server.origin}${path}`);
  const body = await response.text();
  expect(response.headers.get("content-length")).toBe(
    String(Buffer.byteLength(body)),
  );
  return { status: response.status, body };
}

test("with streaming off, a page is sent whole", async () => {
  const page = await whole("/");
  expect(page.status).toBe(200);
  expect(page.body).toContain("awaited part");
});

test("with streaming off, the 500 page rendered for a thrown error is sent whole too", async () => {
  const page = await whole("/boom");
  expect(page.status).toBe(500);
  expect(page.body).toContain("Rendered error page");
});
