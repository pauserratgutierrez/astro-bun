import type { APIRoute } from "astro";

// Matches what [id].astro does, after it: it answers the items that page did not prerender.
export const GET: APIRoute = ({ params }) =>
  new Response(`On-demand item ${params.rest}`);
