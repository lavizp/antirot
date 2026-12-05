# 01 — Define Schema

## Objective

Add Prisma models for LittlerBooks summaries and categories in `packages/db`, generate the Prisma client, and apply the schema to Postgres. This is the foundation for idempotent ingestion.

## Current state (verified)

- `packages/db/prisma/schema/schema.prisma` contains only `generator` + `datasource` (no models).
- Prisma config: `packages/db/prisma.config.ts` (schema path `prisma/schema`, migrations `prisma/migrations`, datasource `env("DATABASE_URL")`).
- DB client factory: `packages/db/src/index.ts` exports `createPrismaClient(env)` using `@prisma/adapter-pg`.
- Scripts exist: `db:generate`, `db:push`, `db:migrate` in `packages/db/package.json`.

## Design decisions

- **Canonical key:** `slug` (from `/summary/<slug>`). Unique. Used for upsert.
- **Source traceability:** keep `sourceUrl`, `sourceUpdatedAt` (sitemap/JSON-LD lastmod), `lastSeenAt`, `ingestedAt`.
- **Public content only:** do not store paywalled "If You Just Remember One Thing".
- **Categories:** many-to-many (`BookSummary` <-> `Category`) normalized for filtering.
- **Text storage:** `contentMarkdown` (source of truth) + optional `contentText` (nullable, can be derived later). Store description separately.
- **Images:** store remote `coverImageUrl` in v1.

## Proposed schema

Create `packages/db/prisma/schema/littlerbooks.prisma` (or add to a schema file under `prisma/schema/` — Prisma 7 multi-file schema is already configured by folder).

```prisma
enum IngestSource {
  LITTLERBOOKS
}

model BookSummary {
  id               String       @id @default(cuid())
  source           IngestSource @default(LITTLERBOOKS)
  slug             String
  sourceUrl        String
  title            String
  author           String
  description      String?      @db.Text
  contentMarkdown  String       @db.Text
  oneThing         String?      @db.Text // always null for LittlerBooks (paywalled) - reserved
  coverImageUrl    String?
  readingTimeMinutes Float?
  sourcePublishedAt DateTime?
  sourceUpdatedAt   DateTime?
  lastSeenAt        DateTime?
  ingestedAt        DateTime     @default(now())
  createdAt         DateTime     @default(now())
  updatedAt         DateTime     @updatedAt

  categories BookSummaryCategory[]

  @@unique([source, slug])
  @@unique([source, sourceUrl])
  @@index([sourceUpdatedAt])
  @@index([title])
  @@index([author])
  @@map("book_summaries")
}

model Category {
  id        String   @id @default(cuid())
  slug      String   @unique
  name      String
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt

  summaries BookSummaryCategory[]

  @@map("categories")
}

model BookSummaryCategory {
  bookSummaryId String
  categoryId    String

  bookSummary BookSummary @relation(fields: [bookSummaryId], references: [id], onDelete: Cascade)
  category    Category    @relation(fields: [categoryId], references: [id], onDelete: Cascade)

  @@id([bookSummaryId, categoryId])
  @@index([categoryId])
  @@map("book_summary_categories")
}
```

### Notes on fields

- `@@unique([source, slug])` allows future sources without collisions.
- `oneThing` is intentionally nullable and never populated by this scraper; comment makes the policy explicit.
- `readingTimeMinutes` float because source gives `4.6 minutes`.
- `sourcePublishedAt` / `sourceUpdatedAt` come from JSON-LD / sitemap; `updatedAt` is local row update.
- Use `@db.Text` for markdown/description to avoid accidental length limits.
- If you prefer a single-source v1, you can drop `source` and use `@unique` on `slug`; keep `source` if there is any chance of adding more sources.

### Optional (defer unless needed)

```prisma
model IngestRun {
  id          String    @id @default(cuid())
  source      IngestSource
  startedAt   DateTime  @default(now())
  finishedAt  DateTime?
  status      String    // running|success|failed|partial
  mode        String    // full|incremental|single
  discovered  Int       @default(0)
  created     Int       @default(0)
  updated     Int       @default(0)
  skipped     Int       @default(0)
  failed      Int       @default(0)
  errorSample String?   @db.Text
  @@map("ingest_runs")
}
```

Only add this in v1 if you want run history in DB; console logging is enough otherwise.

## Implementation steps

1. **Create schema file**
   - Add `packages/db/prisma/schema/littlerbooks.prisma` with the model(s) above.
   - Keep existing `schema.prisma` generator/datasource intact.

2. **Validate schema**
   - From repo root or `packages/db`:
   ```bash
   bun run --filter @antirot/db db:generate
   ```
   - Confirms Prisma schema compiles and client is generated to `packages/db/prisma/generated`.

3. **Apply to local DB**
   - Ensure `DATABASE_URL` is set (usually `apps/web/.env` / env loaded by varlock; follow existing project env workflow).
   - For dev:
   ```bash
   bun run --filter @antirot/db db:push
   ```
   - For a tracked migration (preferred when schema stabilizes):
   ```bash
   bun run --filter @antirot/db db:migrate -- --name add_littlerbooks_models
   ```

4. **Verify generated types**
   - Confirm `packages/db/prisma/generated/client` includes `bookSummary`, `category`, `bookSummaryCategory`.
   - Quick smoke check (node/bun one-liner or Prisma Studio):
   ```bash
   bun run --filter @antirot/db db:studio
   ```

5. **Export considerations**
   - No change needed in `packages/db/src/index.ts`; it already exports `createPrismaClient` and `Database` type. The generated client carries the new models.

## Migration / rollout notes

- This is additive (new tables only) — safe.
- If using `db:push` during early iteration, switch to `db:migrate` before sharing/production.
- The repo has `packages/db/prisma/migrations/.gitkeep`; real migrations will create folders here.

## Acceptance criteria

- `db:generate` succeeds.
- DB has `book_summaries`, `categories`, `book_summary_categories` tables (and enums as applicable).
- Prisma client exposes typed `db.bookSummary.upsert/findUnique/...`.
- Unique constraints prevent duplicate `(source, slug)` rows.

## Risks

- **Enum vs string for source:** enum is type-safe but requires migration to extend; string is looser. Prefer enum with a single value.
- **Text size:** markdown bodies are small (a few KB) — `TEXT` is fine.
- **Naming alignment:** confirm frontend/API naming (`BookSummary` vs `Summary` vs `Book`) before migration is locked; renaming later is cheap now, costly after deploy.
