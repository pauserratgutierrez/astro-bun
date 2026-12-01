# The test suite on Linux, as CI runs it, from a machine on any OS: Node for the Astro CLI, Bun for the rest. Signals and other Linux behavior are tested here.
#   docker build -f test/Dockerfile -t astro-bun-test . && docker run --rm astro-bun-test
FROM oven/bun:1.4.5-slim AS bun

FROM node:26.14.0-bookworm-slim
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /work
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
CMD ["bun", "run", "test"]
