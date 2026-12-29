import type { AstroLoggerDestination, AstroLoggerMessage } from "astro";

// A log destination that still sends its last lines as it closes, as one that ships them to a service does.
export default (): AstroLoggerDestination => ({
  write: ({ message }: AstroLoggerMessage) => console.log(message),
  async close() {
    await new Promise((resolve) => setTimeout(resolve, 50));
    console.log("log closed");
  },
});
