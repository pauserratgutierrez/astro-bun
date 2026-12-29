import type { APIRoute } from "astro";

// Ends the server, as a crash does.
export const GET: APIRoute = () => process.exit(7);
