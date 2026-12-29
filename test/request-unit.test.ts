import { expect, test } from "bun:test";
import { createRequestFromNodeRequest } from "astro/app/node";
import { forAstro } from "../src/request.js";

const DOMAINS = [
  [],
  [{ hostname: "example.com" }],
  [{ hostname: "example.com", protocol: "http", port: "8080" }],
  [{ hostname: "**.example.com", protocol: "https" }],
  [{ hostname: "*.example.com", protocol: "HTTPS", port: "443" }],
  [{ hostname: "a.example.com", port: "" }, { port: "80" }],
];
const HOSTS = [
  "example.com",
  "EXAMPLE.com:8080",
  "a.example.com",
  "a.example.com:443",
  "a.b.example.com",
  "notexample.com",
  "user@example.com",
  "127.1",
];
const PROTOCOLS = ["", "https", "HTTPS, http", "http", "ftp", "a b"];
const FORWARDED_HOSTS = ["", "a.example.com, x", "example.com"];
// The last one is a pattern to String.replace, which must not read it.
const PORTS = ["", "443", "8080, 1", "x", "808$10"];

// src/request.ts chooses the host and protocol Astro then checks: this fails when an upgrade of Astro's Node adapter chooses otherwise.
test("decides on Host and X-Forwarded-* as Astro's Node adapter does", () => {
  for (const allowedDomains of DOMAINS)
    for (const protocol of ["http", "https"]) {
      const server = {
        protocol,
        port: 4321,
        requestIP: () => ({ address: "127.0.0.1" }),
      };
      for (const host of HOSTS)
        for (const proto of PROTOCOLS)
          for (const forwardedHost of FORWARDED_HOSTS)
            for (const port of PORTS) {
              const headers = {
                host,
                "x-forwarded-proto": proto,
                "x-forwarded-host": forwardedHost,
                "x-forwarded-port": port,
                "x-forwarded-for": "203.0.113.7",
              };
              const theirs = createRequestFromNodeRequest(
                {
                  url: "/a?b",
                  headers,
                  socket: {
                    encrypted: protocol === "https",
                    remoteAddress: "127.0.0.1",
                  },
                } as never,
                { allowedDomains, port: server.port },
              );
              const ours = forAstro(
                // As Bun builds it, from the Host header.
                new Request(`${protocol}://${host}/a?b`, { headers }),
                server as never,
                allowedDomains,
              );
              expect(
                [ours.request.url, ours.clientAddress],
                JSON.stringify([allowedDomains, protocol, headers]),
              ).toEqual([
                theirs.url,
                Reflect.get(theirs, Symbol.for("astro.clientAddress")),
              ]);
            }
    }
});
