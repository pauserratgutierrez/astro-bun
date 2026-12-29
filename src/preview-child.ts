// The built server as `astro preview` runs it, on Bun: `bun preview-child.js <entry.mjs>`, with an IPC channel to the preview's process.
import { pathToFileURL } from "node:url";

// The channel closes when the preview's process ends, however it ends, and the server ends with it.
process.on("disconnect", () => process.exit(0));
// Set for an app that runs its own Bun.serve, in `.env` for one, it would leave the preview serving nothing.
delete process.env.ASTRO_BUN_AUTOSTART;
// The entry's top-level code ends once Bun.serve listens, or exits the process when it cannot.
await import(pathToFileURL(process.argv[2]!).href);
process.send!("listening");
