# 05 — Upsert and Idempotency

## Objective

Persist parsed summaries into Postgres safely and idempotently. Re-running the ingestion should not create duplicates and should update changed records cleanly.

## Core rule

Use `slug` (scoped by source) as the canonical identity. Every write is an upsert.

## Data flow

For each `ParsedSummary`:

1. Ensure categories exist (upsert by `slug`).
2. Upsert `BookSummary` by `(source, slug)`.
3. Sync summary-category relations.
4. Record `lastSeenAt` (and `ingestedAt` on create; always update `updatedAt` via Prisma).

## Implementation

### 1) Category upsert

```ts
async function upsertCategories(db: Database, categories: { slug: string; name: string }[]) {
  const results = [];
  for (const cat of categories) {
    const row = await db.category.upsert({
      where: { slug: cat.slug },
      create: { slug: cat.slug, name: cat.name },
      update: { name: cat.name },
    });
    results.push(row);
  }
  return results;
}
```

Small N (1-3 categories per book) so sequential is fine. Can batch with `Promise.all` if desired.

### 2) Summary upsert + relation sync

Use a transaction per summary to keep category links consistent:

```ts
async function upsertSummary(db: Database, parsed: ParsedSummary) {
  return db.$transaction(async (tx) => {
    const categories = [];
    for (const cat of parsed.categories) {
      categories.push(await tx.category.upsert({
        where: { slug: cat.slug },
        create: { slug: cat.slug, name: cat.name },
        update: { name: cat.name },
      }));
    }

    const existing = await tx.bookSummary.findUnique({
      where: { source_slug: { source: "LITTLERBOOKS", slug: parsed.slug } },
      select: { id: true },
    });

    const summary = await tx.bookSummary.upsert({
      where: { source_slug: { source: "LITTLERBOOKS", slug: parsed.slug } },
      create: {
        source: "LITTLERBOOKS",
        slug: parsed.slug,
        sourceUrl: parsed.sourceUrl,
        title: parsed.title,
        author: parsed.author,
        description: parsed.description,
        contentMarkdown: parsed.contentMarkdown,
        coverImageUrl: parsed.coverImageUrl,
        readingTimeMinutes: parsed.readingTimeMinutes,
        sourcePublishedAt: parsed.sourcePublishedAt,
        sourceUpdatedAt: parsed.sourceUpdatedAt,
        lastSeenAt: new Date(),
        categories: {
          create: categories.map((c) => ({ categoryId: c.id })),
        },
      },
      update: {
        sourceUrl: parsed.sourceUrl,
        title: parsed.title,
        author: parsed.author,
        description: parsed.description,
        contentMarkdown: parsed.contentMarkdown,
        coverImageUrl: parsed.coverImageUrl,
        readingTimeMinutes: parsed.readingTimeMinutes,
        sourcePublishedAt: parsed.sourcePublishedAt,
        sourceUpdatedAt: parsed.sourceUpdatedAt,
        lastSeenAt: new Date(),
        categories: {
          deleteMany: {},
          create: categories.map((c) => ({ categoryId: c.id })),
        },
      },
    });

    return { summary, created: !existing };
  });
}
```

Notes:
- `source_slug` refers to the compound unique name Prisma generates from `@@unique([source, slug])`. Confirm actual name after `db:generate` (may be `source_slug`).
- Relation sync uses deleteMany+create for simplicity. This is safe inside the per-summary transaction and avoids diff logic.
- For a small dataset (221 rows, few categories) this is efficient enough.

### 3) Incremental skip logic

Before fetch/parse, decide whether to skip:

```ts
async function shouldSkip(db: Database, item: DiscoveredSummary, options: IngestOptions) {
  if (options.full || options.dryRun && !options.force) return false; // dry-run may still fetch/parse
  if (!item.sourceUpdatedAt) return false;

  const existing = await db.bookSummary.findUnique({
    where: { source_slug: { source: "LITTLERBOOKS", slug: item.slug } },
    select: { sourceUpdatedAt: true },
  });

  if (!existing) return false;
  if (!existing.sourceUpdatedAt) return false;

  return existing.sourceUpdatedAt.getTime() >= item.sourceUpdatedAt.getTime();
}
```

Policy:
- `--full` => never skip.
- No existing row => ingest.
- No source `lastmod` => ingest (be safe).
- Existing `sourceUpdatedAt >=` sitemap lastmod => skip.

Log skipped items at debug level; count them.

### 4) Dry-run behavior

When `--dry-run`:
- Discover and parse normally.
- Do not call upsert.
- Print what would be created/updated by checking existence:
  ```ts
  const existing = await db.bookSummary.findUnique({ where: { source_slug: ... }, select: { id: true } });
  report.wouldCreate++ / report.wouldUpdate++
  ```
- Still useful for validating parser and selectors.

### 5) Batching / concurrency

DB writes are cheap here; limit concurrency to avoid pool pressure:

- Concurrency default 2 (also good for polite scraping).
- Process items with a simple worker pool:
  ```ts
  async function runPool<T, R>(items: T[], concurrency: number, fn: (item: T) => Promise<R>) { ... }
  ```
- Keep it dependency-free (small async pool) or process sequentially in v1.

Sequential is acceptable for 221 items; a small pool is a nice improvement.

### 6) Handling deletions / missing pages

Optional (defer): if a slug exists in DB but is no longer in sitemap:
- mark `archivedAt` / `isActive=false` (requires schema field), or
- leave untouched and only log.

Do **not** hard-delete automatically in v1.

### 7) Stats

Return/update:

```ts
interface IngestStats {
  discovered: number;
  processed: number;
  created: number;
  updated: number;
  skipped: number;
  failed: number;
  failures: { slug: string; error: string }[];
}
```

Print final JSON-ish summary line for easy reading.

## Acceptance criteria

- Running ingest twice creates no duplicate `book_summaries` rows.
- Second run with unchanged sitemap lastmods skips most/all items in incremental mode.
- `--full` reprocesses items.
- Category rows are unique by slug and linked correctly.
- A failed item does not roll back previous successful items.
- Dry-run performs zero writes.

## Verification queries

```sql
select count(*) from book_summaries;
select count(*) from categories;
select count(*) from book_summary_categories;
select slug, count(*) from book_summaries group by slug having count(*) > 1;
select s.slug, count(c.category_id) as cats
from book_summaries s left join book_summary_categories c on c.book_summary_id=s.id
group by s.slug order by cats asc limit 20;
```

Or via Prisma Studio.

## Risks

- **Compound unique name mismatch:** confirm generated client key (`source_slug`) after schema generation.
- **Transaction timeout:** unlikely for single-row upserts; keep transaction minimal.
- **Category name drift:** upsert updates name — good.
- **Partial relation sync without transaction:** avoid by keeping deleteMany+create inside `$transaction`.
- **Clock/timezone parsing:** store UTC dates; parse `YYYY-MM-DD` as UTC (`new Date("2024-05-22T00:00:00Z")`) to avoid off-by-one.
