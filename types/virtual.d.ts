declare module "virtual:astro-bun:config" {
  /** What the integration hands the server at build time. */
  const config: {
    /** The name or address `server.host` stands for in the Astro config. */
    host: string;
    /** `server.port` from the Astro config. */
    port: number;
    idleTimeout: number;
    /** Absent for Bun's default. */
    maxRequestBodySize?: number;
    shutdownTimeout: number;
    /** Bytes of static files, compressed copies included, kept in memory. */
    staticMemoryBudget: number;
    streaming: boolean;
    preload: boolean;
  };
  export default config;
}
