# LittlerBooks Ingestion Pipeline — Implementation Plans

This folder contains the 8-step implementation plan for scraping `https://littlerbooks.com` and ingesting book summaries into the project's Postgres database (Prisma/`@antirot/db`).

> Note: These plans were requested under `docs/scraping/` in the repo, but Plan mode only allows writing plan files under `/home/lavizp/.opencode/plan/`. Copy/move them into `docs/scraping/` after switching agents if you want them versioned in the repo.

## Scope

- **Source:** `https://littlerbooks.com` (221 `/summary/<slug>` pages at time of analysis)
- **Target DB:** Postgres via `packages/db` (`@antirot/db`, Prisma 7, `@prisma/adapter-pg`)
- **Runtime:** Bun/TypeScript script (monorepo: `bun` + `turbo`)
- **Primary extraction surface:** `sitemap.xml` for discovery + `/summary/<slug>.md` for content + HTML/JSON-LD fallback
- **Non-goal:** bypassing paywalled "If You Just Remember One Thing" or subscriber-only downloads

## Execution order

1. [01 - Define schema](./01-define-schema.md)
2. [02 - Script skeleton](./02-script-skeleton.md)
3. [03 - Discovery](./03-discovery.md)
4. [04 - Parser](./04-parser.md)
5. [05 - Upsert and idempotency](./05-upsert-idempotency.md)
6. [06 - Robustness and CLI](./06-robustness-cli.md)
7. [07 - End-to-end verification](./07-end-to-end-verification.md)
8. [08 - Read API and image mirroring](./08-read-api-and-image-mirroring.md)

## Key decisions (locked for v1)

- Use `slug` as the canonical identity (unique, deterministic from source URL).
- Idempotent upserts; safe to re-run.
- Store public content only; `oneThing` remains `null` (paywalled on source).
- Store original cover image URL in v1 (no mirroring).
- Polite crawl: low concurrency, request delay/jitter, explicit User-Agent, retries with backoff.

## Prerequisites

- Postgres reachable via `DATABASE_URL` (see `packages/db/.env.schema` / `apps/web/.env.schema`).
- `bun install` completed.
- `bun run db:generate` after schema changes.

## Suggested final command shape

```bash
# full run
bun run --filter @antirot/db ingest:littlerbooks

# dry run / single item
bun run --filter @antirot/db ingest:littlerbooks -- --dry-run --slug atomic-habits
```

(Exact script name finalized in step 2.)
