import type { CacheProviderFactory } from "astro";

// A cache provider that writes once the response is on its way, as one that revalidates a stale page does.
const provider: CacheProviderFactory = () => ({
  name: "late-write",
  onRequest({ url, waitUntil }, next) {
    if (url.pathname === "/quick")
      waitUntil?.(
        new Promise((resolve) => setTimeout(resolve, 500)).then(() =>
          console.log("written after the response"),
        ),
      );
    return next();
  },
  invalidate: async () => {},
});
export default provider;
