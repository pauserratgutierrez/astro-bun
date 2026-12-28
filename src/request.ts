import type { Server } from "bun";
import type { BaseApp } from "astro/app";

type AllowedDomains = NonNullable<ReturnType<BaseApp["getAllowedDomains"]>>;

/**
 * The request Astro renders, and the client's address for `app.render()`. Bun builds `request.url` from the Host header, which the client writes, so the URL is kept only when Host matches `security.allowedDomains`; otherwise it is `localhost` on the server's port, as in Astro's Node adapter. Astro applies X-Forwarded-Proto, -Host, and -Port itself.
 * The client's address is the first X-Forwarded-For entry when Host or X-Forwarded-Host matched, else the socket's.
 * The rules are Astro's since 7.4.11 (`validateHost` and `validateForwardedHeaders`, which it does not export; the public `BaseApp.validateForwardedHost` checks one host with them since 7.4.13, but cannot pick the protocol Host is matched with): X-Forwarded-Proto counts only when an entry allows it for the host in use, whatever its case since 7.5.0, and an entry matches protocol, host, and port together, as image `remotePatterns` do since 7.4.14.
 */
export function forAstro(
  request: Request,
  server: Server<unknown>,
  domains: AllowedDomains,
): { request: Request; clientAddress: string | undefined } {
  const { headers } = request;
  const scheme = request.url.startsWith("https:") ? "https" : "http";
  let hostTrusted = false;
  let proxied = false;
  if (domains.length > 0) {
    // In lowercase, as Astro applies it since 7.5.0: every protocol `admits` sees is then lowercase.
    let proto = first(headers.get("x-forwarded-proto"));
    if (proto !== undefined)
      proto = /^[a-z][a-z0-9+.-]*$/i.test(proto)
        ? proto.toLowerCase()
        : undefined;
    let port = first(headers.get("x-forwarded-port"));
    if (port !== undefined && !/^\d{1,5}$/.test(port)) port = undefined;
    const protocols = proto === undefined ? [scheme] : [proto, scheme];
    const host = parseHost(headers.get("host"));
    const forwardedHost = parseHost(first(headers.get("x-forwarded-host")));
    // The protocol an entry allows for X-Forwarded-Host, else for Host: the host in use.
    const forwarded =
      forwardedHost && protocolFor(forwardedHost, protocols, port, domains);
    const protocol =
      forwarded ?? (host && protocolFor(host, protocols, port, domains));
    // The protocol Host is validated with: X-Forwarded-Proto when an entry allowed it for the host in use, else the server's.
    const hostProtocol =
      proto !== undefined && protocol === proto ? proto : scheme;
    hostTrusted = host !== undefined && admits(domains, hostProtocol, host);
    proxied = hostTrusted || forwarded !== undefined;
  }
  const trusted = hostTrusted
    ? request
    : onLocalhost(request, `${scheme}://localhost:${server.port}`);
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
  if (value === null) return undefined;
  const comma = value.indexOf(",");
  return (comma === -1 ? value : value.slice(0, comma)).trim() || undefined;
}

interface Host {
  hostname: string;
  port: string | undefined;
}

/**
 * A plain `hostname[:port]`, the only Host or X-Forwarded-Host Astro accepts, with the hostname a URL reads from it.
 * Anything else is refused: with `/`, `\`, or `@`, Bun's `request.url` is a bare path, not a URL.
 */
function parseHost(value: string | null | undefined): Host | undefined {
  if (!value || !/^[\w-]+(?:\.[\w-]+)*(?::\d{1,5})?$/.test(value))
    return undefined;
  const [name, port] = value.split(":") as [string, string?];
  const hostname = URL.parse(`http://${value}`)?.hostname;
  return hostname === name.toLowerCase() ? { hostname, port } : undefined;
}

/** The first protocol an entry allows for this host, with the forwarded port or without it. */
function protocolFor(
  host: Host,
  protocols: string[],
  port: string | undefined,
  domains: AllowedDomains,
): string | undefined {
  return protocols.find(
    (protocol) =>
      (port !== undefined && admits(domains, protocol, host, port)) ||
      admits(domains, protocol, host),
  );
}

const DEFAULT_PORTS: Record<string, string> = { http: "80", https: "443" };

/**
 * Whether an entry allows this protocol (lowercase), host, and port together, as `matchOrigin` in `@astrojs/internal-helpers` 0.14.0 does. An entry's protocol compares ignoring case, and an entry without one allows http and https.
 * A forwarded port matches only an entry that lists it; otherwise an entry's port matches the host's, or the protocol's default.
 */
function admits(
  domains: AllowedDomains,
  protocol: string,
  host: Host,
  forwardedPort?: string,
): boolean {
  return domains.some(
    (entry) =>
      (entry.protocol
        ? entry.protocol.toLowerCase() === protocol
        : protocol === "http" || protocol === "https") &&
      hostnameMatches(host.hostname, entry.hostname) &&
      (forwardedPort !== undefined
        ? entry.port === forwardedPort
        : !entry.port || entry.port === (host.port ?? DEFAULT_PORTS[protocol])),
  );
}

/** An entry's hostname, where `*.` stands for one subdomain level and `**.` for any. */
function hostnameMatches(
  hostname: string,
  pattern: string | undefined,
): boolean {
  if (!pattern) return true;
  if (pattern.startsWith("**.")) {
    const base = pattern.slice(2);
    return hostname !== base && hostname.endsWith(base);
  }
  if (pattern.startsWith("*.")) {
    const base = pattern.slice(1);
    return (
      hostname.endsWith(base) && !hostname.slice(0, -base.length).includes(".")
    );
  }
  return pattern === hostname;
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
