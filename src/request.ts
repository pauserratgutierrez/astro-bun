import type { Server } from "bun";
import { BaseApp } from "astro/app";

type AllowedDomains = NonNullable<ReturnType<BaseApp["getAllowedDomains"]>>;

/**
 * The request Astro renders, and the client's address for `app.render()`. Bun builds `request.url` from the Host header, which the client writes, so the URL is kept only when Host matches `security.allowedDomains`; otherwise it is `localhost` on the server's port, as in Astro's Node adapter. Astro applies X-Forwarded-Proto, -Host, and -Port itself.
 * The client's address is the first X-Forwarded-For entry when Host or X-Forwarded-Host matched, else the socket's.
 * An entry matches protocol, host, and port together, by Astro's own check. X-Forwarded-Proto counts only when an entry allows it for the host in use: X-Forwarded-Host when an entry allows that one, else Host.
 */
export function forAstro(
  request: Request,
  server: Server<unknown>,
  domains: AllowedDomains,
): { request: Request; clientAddress: string | undefined } {
  const { headers } = request;
  const scheme = server.protocol ?? "http";
  let hostTrusted = false;
  let proxied = false;
  if (domains.length > 0) {
    // A malformed protocol or port matches no entry.
    const proto = first(headers.get("x-forwarded-proto"));
    const port = first(headers.get("x-forwarded-port"));
    const host = headers.get("host") ?? "";
    const allows = (host: string, protocol: string) =>
      BaseApp.validateForwardedHost(host, domains, protocol);
    // The first protocol an entry allows for a host, with its own port or with the forwarded one in its place. Without canParse, a port past 65535 would be replaced instead of refused.
    const protocolFor = (host: string) =>
      [proto, scheme].find(
        (protocol) =>
          protocol !== undefined &&
          (allows(host, protocol) ||
            (port !== undefined &&
              URL.canParse(`http://${host}`) &&
              allows(
                // A function, so a `$` in the header stays text.
                host.replace(/(:\d{1,5})?$/, () => `:${port}`),
                protocol,
              ))),
      );
    const forwarded = protocolFor(first(headers.get("x-forwarded-host")) ?? "");
    const protocol = forwarded ?? protocolFor(host);
    hostTrusted = protocol !== undefined && allows(host, protocol);
    proxied = hostTrusted || forwarded !== undefined;
  }
  const trusted = hostTrusted
    ? request
    : // A server on a unix socket has no port.
      onLocalhost(request, `${scheme}://localhost:${server.port ?? ""}`);
  return {
    request: request.method === "HEAD" ? abortable(trusted) : trusted,
    clientAddress:
      (proxied ? first(headers.get("x-forwarded-for")) : undefined) ??
      server.requestIP(request)?.address,
  };
}

/**
 * The same request, with a signal Astro can abort too, through a function left on it as its Node adapter does. Astro answers a HEAD from an endpoint's GET and since 7.5.4 cancels the body, aborting the signal first: a GET that stops only on `request.signal` would otherwise go on writing to a closed stream, which from a timer ends the process.
 */
function abortable(request: Request): Request {
  const controller = new AbortController();
  const signal = AbortSignal.any([request.signal, controller.signal]);
  return Object.assign(new Request(request, { signal }), {
    [Symbol.for("astro.abortRequest")]: () => controller.abort(),
  });
}

/** The first value of a header that proxies join with commas. */
function first(value: string | null): string | undefined {
  return value?.split(",")[0]?.trim() || undefined;
}

/** The path and query of `request.url` as Bun built it: a full URL, or a bare path when Host was unusable. */
export function pathAndQuery(url: string): string {
  const at = url.startsWith("/") ? 0 : url.indexOf("/", url.indexOf("//") + 2);
  return at === -1 ? "/" : url.slice(at);
}

/** The same request at another origin. */
function onLocalhost(request: Request, origin: string): Request {
  return new Request(
    origin + pathAndQuery(request.url),
    // Copying the request itself costs less, but Bun then splits a body in two and keeps in memory what the half nobody reads holds.
    request.body === null
      ? request
      : {
          method: request.method,
          headers: request.headers,
          body: request.body,
          signal: request.signal,
        },
  );
}
