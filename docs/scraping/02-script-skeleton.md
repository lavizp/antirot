# 02 — Script Skeleton

## Objective

Create a runnable Bun/TypeScript ingestion entrypoint inside `packages/db` that loads env, constructs the Prisma client, accepts CLI args, and runs a no-op/dry-run pipeline end to end.

## Why in `packages/db`

- `packages/db` already owns Prisma, DB env schema (`DATABASE_URL`), and `createPrismaClient`.
- Keeps DB access inside the DB package boundary (consistent with repo guidance).
- Avoids duplicating env loading/prisma wiring in `apps/web`.

## Proposed file layout

```
packages/db/src/ingest/littlerbooks/
  run.ts            # CLI entrypoint
  config.ts         # constants + parsed options
  types.ts          # shared types
  discover.ts       # sitemap discovery (step 3)
  fetch.ts          # HTTP helpers (step 3/6)
  parse-summary.ts  # markdown/html parsing (step 4)
  upsert.ts         # DB writes (step 5)
  logger.ts         # small structured logger (step 6, optional)
```

Start with `run.ts`, `config.ts`, `types.ts` only; add others in later steps.

## Package scripts

Add to `packages/db/package.json`:

```json
{
  "scripts": {
    "ingest:littlerbooks": "bun run src/ingest/littlerbooks/run.ts"
  }
}
```

Optionally add root convenience in `package.json`:

```json
{
  "scripts": {
    "ingest:littlerbooks": "turbo run ingest:littlerbooks -F @antirot/db --"
  }
}
```

Prefer the root `--filter` form for consistency with existing scripts. Decide one canonical invocation and document it.

## CLI contract (v1)

```
bun run --filter @antirot/db ingest:littlerbooks -- [options]

Options:
  --slug <slug>        Ingest a single summary (e.g. atomic-habits)
  --limit <n>          Max items to process
  --full               Ignore lastmod/skip logic; refetch all
  --dry-run            Fetch/parse but do not write to DB
  --concurrency <n>    Parallel fetch/parse workers (default: 2)
  --delay-ms <n>       Delay between requests per worker (default: 750)
  --help               Print usage
```

Use simple `process.argv` parsing (no dependency) unless the repo already has a CLI lib. Keep it explicit.

## Config/types

`types.ts`:

```ts
export type IngestMode = "full" | "incremental" | "single";

export interface IngestOptions {
  slug?: string;
  limit?: number;
  full: boolean;
  dryRun: boolean;
  concurrency: number;
  delayMs: number;
}

export interface DiscoveredSummary {
  slug: string;
  sourceUrl: string;
  sourceUpdatedAt?: Date; // sitemap lastmod
  coverImageUrl?: string;  // sitemap image:loc
}

export interface ParsedSummary {
  slug: string;
  sourceUrl: string;
  title: string;
  author: string;
  description?: string;
  contentMarkdown: string;
  coverImageUrl?: string;
  readingTimeMinutes?: number;
  sourcePublishedAt?: Date;
  sourceUpdatedAt?: Date;
  categories: { slug: string; name: string }[];
}

export interface IngestStats {
  discovered: number;
  processed: number;
  created: number;
  updated: number;
  skipped: number;
  failed: number;
  startedAt: Date;
  finishedAt?: Date;
}
```

`config.ts`:

```ts
export const SOURCE = {
  key: "littlerbooks" as const,
  baseUrl: "https://littlerbooks.com",
  sitemapUrl: "https://littlerbooks.com/sitemap.xml",
  summaryPath: (slug: string) => `/summary/${slug}`,
  summaryMdPath: (slug: string) => `/summary/${slug}.md`,
};

export const DEFAULTS = {
  concurrency: 2,
  delayMs: 750,
  timeoutMs: 15_000,
  maxRetries: 3,
  userAgent: "antirot-ingest/1.0 (+https://littlerbooks.com source; polite low-rate crawl)",
} as const;
```

## Entrypoint skeleton (`run.ts`)

```ts
import { createPrismaClient } from "../.."; // or "@antirot/db" depending on local import convention
import { ENV } from "../../env";
import { parseArgs } from "./config"; // or inline

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const db = createPrismaClient(ENV);

  console.log("[ingest:littlerbooks] starting", options);

  try {
    // step 3: const discovered = await discoverSummaries(options)
    // step 4: parse each
    // step 5: upsert each
    // for now: fetch sitemap count only / or no-op dry run
    console.log("[ingest:littlerbooks] skeleton OK");
  } finally {
    await db.$disconnect();
  }
}

main().catch((err) => {
  console.error("[ingest:littlerbooks] fatal", err);
  process.exit(1);
});
```

### Env loading note

- `packages/db/src/env.ts` is varlock-generated. The script must run in a context where Varlock resolves env (same as other DB commands).
- Follow existing repo pattern: run from package/root via turbo/bun script; do not rely on Bun auto-loading `.env` (bun auto-loading is disabled per README).
- If needed, use the same invocation style as other tools that depend on Varlock (`varlock run -- ...` or package script context). Confirm by running a tiny DB connect check first.

## DB connect smoke test

Before building scraping logic, validate the skeleton can connect:

```ts
await db.$queryRaw`SELECT 1`;
```

This catches env/adapter issues early.

## Error handling / exit codes

- Fatal (bad args, DB unreachable, sitemap unavailable): log error, exit `1`.
- Partial item failures: log, continue, exit `1` only if failures exceed threshold (configurable later) or at least report non-zero when any failed (decide; document). A simple rule: exit `1` when `failed > 0` after full run, `0` otherwise.
- Always disconnect Prisma in `finally`.

## Acceptance criteria

- Command runs: `bun run --filter @antirot/db ingest:littlerbooks -- --dry-run --help` (or equivalent).
- Script loads env, creates Prisma client, performs `SELECT 1`, disconnects cleanly.
- `--dry-run` makes no DB writes.
- Invalid args produce a clear message and exit code 1.

## Risks

- **Varlock/env resolution:** the most common snag. Validate with the smoke test before adding network logic.
- **Import paths:** `packages/db` exports are configured via package exports; inside the package prefer relative imports or package-local paths consistently.
- **Bun vs Node APIs:** use standard `fetch`/`URL`/`DOMParser` alternatives that work under Bun; avoid Node-only assumptions unless verified.
