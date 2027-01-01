# ── Stage 1: Build ────────────────────────────────────────────────────────────
FROM node:24-alpine AS builder
WORKDIR /app

RUN corepack enable && corepack prepare pnpm@10.34.11 --activate

COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

COPY . .
RUN npx mastra build --studio
# DuckDB (traces and cost metrics) is a native module: fail the image build,
# not the deploy, if its Alpine (musl) binary doesn't load.
RUN cd .mastra/output && node --input-type=module -e "const { DuckDBStore } = await import('@mastra/duckdb'); const s = new DuckDBStore({ path: ':memory:' }); await s.observability.init(); await s.close();"

# ── Stage 2: Runtime ──────────────────────────────────────────────────────────
FROM node:24-alpine AS runtime
WORKDIR /app

RUN corepack enable && corepack prepare pnpm@10.34.11 --activate

# Copy the full node_modules from builder — Mastra's bundler does not fully
# tree-shake all runtime dependencies, so a fresh --prod install won't work.
COPY package.json pnpm-lock.yaml ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/.mastra ./.mastra

EXPOSE 4111
CMD ["pnpm", "start"]
