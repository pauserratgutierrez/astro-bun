import { describe, expect, test } from "bun:test";
import { listFiles } from "../src/static-files.js";
import { choose, etagMatches, routeKey, routesFor } from "../src/static.js";

const PATHS = ["index.html", "about/index.html", "404.html", "robots.txt"];

test("a client directory that is not there has no files, and one that cannot be read is an error", async () => {
  expect(await listFiles(`${import.meta.dir}/nowhere`)).toEqual([]);
  await expect(listFiles(import.meta.path)).rejects.toThrow("ENOTDIR");
});

describe("routesFor", () => {
  test("directory format, trailing slash ignored: a page answers with and without the slash", () => {
    expect(routesFor(PATHS, "", "ignore", "directory")).toEqual(
      new Map<string, number | string>([
        ["/index.html", 0],
        ["/about/index.html", 1],
        ["/404.html", 2],
        ["/robots.txt", 3],
        ["/", 0],
        ["/about", 1],
        ["/about/", 1],
      ]),
    );
  });

  test("trailing slash always: the bare URL redirects to the slashed one", () => {
    const routes = routesFor(PATHS, "", "always", "directory");
    expect(routes.get("/about/")).toBe(1);
    expect(routes.get("/about")).toBe("/about/");
    expect(routes.get("/")).toBe(0);
  });

  test("trailing slash never: the slashed URL redirects to the bare one", () => {
    const routes = routesFor(PATHS, "", "never", "directory");
    expect(routes.get("/about")).toBe(1);
    expect(routes.get("/about/")).toBe("/about");
    expect([...routes.keys()].filter((url) => url.startsWith("/404"))).toEqual([
      "/404.html",
    ]);
  });

  test("a base prefixes every URL, its root included", () => {
    const routes = routesFor(PATHS, "/docs", "always", "directory");
    expect(routes.get("/docs/robots.txt")).toBe(3);
    expect(routes.get("/docs/")).toBe(0);
    expect(routes.get("/docs")).toBe("/docs/");
    expect(routesFor(PATHS, "/docs", "never", "directory").get("/docs/")).toBe(
      "/docs",
    );
  });

  test("file format: a page answers without its .html", () => {
    const routes = routesFor(["index.html", "about.html"], "", "never", "file");
    expect(routes.get("/about.html")).toBe(1);
    expect(routes.get("/about")).toBe(1);
    expect(routes.get("/about/")).toBe("/about");
    expect(routes.get("/")).toBe(0);
  });

  test("a file's own path wins over a page's clean URL and over a redirect", () => {
    const routes = routesFor(
      ["about", "about/index.html"],
      "",
      "never",
      "directory",
    );
    expect(routes.get("/about")).toBe(0);
  });
});

describe("routeKey", () => {
  test("encodes each segment as a browser sends it", () => {
    expect(routeKey("/café.txt")).toBe("/caf%C3%A9.txt");
    expect(routeKey("/logo@2x.png")).toBe("/logo@2x.png");
    expect(routeKey("/space name.txt")).toBe("/space%20name.txt");
    expect(routeKey("/100%.txt")).toBe("/100%25.txt");
    expect(routeKey("/q?.txt")).toBe("/q%3F.txt");
    expect(routeKey("/a:b,c=d;e+f.txt")).toBe("/a:b,c=d;e+f.txt");
  });

  test("leaves out a path Bun would read as a pattern", () => {
    expect(routeKey("/:lead.txt")).toBeUndefined();
    expect(routeKey("/a/:id")).toBeUndefined();
    expect(routeKey("/x*y.txt")).toBeUndefined();
  });
});

describe("choose", () => {
  // From the smallest to the file itself, as the server sorts them.
  const variants = [
    { encoding: "br" },
    { encoding: "gzip" },
    { encoding: undefined },
  ] as const;
  const pick = (header: string | null) => choose(header, variants).encoding;

  test("the smallest copy the client accepts, else the file", () => {
    expect(pick(null)).toBeUndefined();
    expect(pick("identity")).toBeUndefined();
    expect(pick("gzip, deflate, br, zstd")).toBe("br");
    expect(pick("gzip, zstd")).toBe("gzip");
    expect(pick("zstd")).toBeUndefined();
    expect(pick("GZIP")).toBe("gzip");
  });

  test("q=0 refuses an encoding, and * takes the rest", () => {
    expect(pick("br;q=0, gzip")).toBe("gzip");
    expect(pick("*")).toBe("br");
    expect(pick("*, br;q=0")).toBe("gzip");
    expect(pick("br;q=0.5")).toBe("br");
  });
});

test("etagMatches compares weakly, in a list, and takes *", () => {
  expect(etagMatches('"a"', '"a"')).toBe(true);
  expect(etagMatches('W/"a"', '"a"')).toBe(true);
  expect(etagMatches('"b", "a"', '"a"')).toBe(true);
  expect(etagMatches("*", '"a"')).toBe(true);
  expect(etagMatches('"a.br"', '"a"')).toBe(false);
});
