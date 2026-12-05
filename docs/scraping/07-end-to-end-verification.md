# 07 — End-to-End Verification

## Objective

Verify the ingestion pipeline works against the real LittlerBooks site and the real Postgres DB, with correct data, idempotency, and operational behavior.

## Preconditions

- Schema applied (`db:generate` + `db:push`/`db:migrate` done).
- `DATABASE_URL` configured for the target environment.
- Script implemented (`ingest:littlerbooks`).
- Network access to `https://littlerbooks.com`.

## Verification sequence

### 1) Smoke test (no DB writes)

```bash
bun run --filter @antirot/db ingest:littlerbooks -- --dry-run --slug atomic-habits
```

Expected:
- exit code 0
- logs show discovered/parsed 1 item
- parsed fields printed or logged (title, author, categories, reading time, content length)
- no DB row created

Check parsed values for `atomic-habits`:
- title: `Atomic Habits: An Easy & Proven Way to Build Good Habits & Break Bad Ones` (or equivalent without trailing `Summary`)
- author: `James Clear`
- categories include `productivity`, `self-help`
- readingTimeMinutes ~ `4.6`
- sourceUpdatedAt = `2024-05-22` (or matching source)
- contentMarkdown contains bullet points and is not empty/nav HTML

### 2) Single-item real write

```bash
bun run --filter @antirot/db ingest:littlerbooks -- --slug atomic-habits
```

Expected:
- exit code 0
- stats show `created=1` (first run)
- DB has 1 `book_summaries` row, 2 categories, 2 join rows

Verify via Prisma Studio:

```bash
bun run --filter @antirot/db db:studio
```

Or a quick query script:

```ts
const row = await db.bookSummary.findUnique({
  where: { source_slug: { source: "LITTLERBOOKS", slug: "atomic-habits" } },
  include: { categories: { include: { category: true } } },
});
```

Checks:
- `sourceUrl` is canonical
- `coverImageUrl` present
- `contentMarkdown` starts around bullet 1 (no site nav)
- `oneThing` is null
- `lastSeenAt` set

### 3) Idempotency (same item)

Run the same command again:

```bash
bun run --filter @antirot/db ingest:littlerbooks -- --slug atomic-habits
```

Expected:
- exit code 0
- `created=0`, `updated=0/1` depending on incremental logic (or `skipped=1` if lastmod unchanged)
- still exactly 1 row for slug `atomic-habits`
- no duplicate categories

### 4) Small batch

```bash
bun run --filter @antirot/db ingest:littlerbooks -- --limit 10
```

Expected:
- discovers 10 items
- creates missing ones
- skips `atomic-habits` if unchanged
- no failures

### 5) Full ingest

```bash
bun run --filter @antirot/db ingest:littlerbooks -- --full
```

Expected:
- discovered = 221 (or current sitemap count; log actual)
- processed = 221
- failed = 0 (ideal). If any fail, inspect and rerun.
- duration reasonable (a few minutes with polite delay)

### 6) Post-ingest DB checks

Run these checks (SQL or Prisma):

```sql
-- total summaries
select count(*) as total from book_summaries where source = 'LITTLERBOOKS';
-- expected: 221 (or current sitemap total)

-- no duplicate slugs
select source, slug, count(*) from book_summaries group by source, slug having count(*) > 1;
-- expected: 0 rows

-- required fields present
select count(*) from book_summaries
where title is null or title = ''
   or author is null or author = ''
   or content_markdown is null or length(content_markdown) < 50
   or source_url is null;
-- expected: 0

-- categories linked
select count(*) from book_summaries s
where not exists (select 1 from book_summary_categories c where c.book_summary_id = s.id);
-- expected: 0 (or investigate outliers)

-- category distribution
select c.slug, c.name, count(*) as books
from categories c
join book_summary_categories bsc on bsc.category_id = c.id
group by c.slug, c.name
order by books desc;

-- reading time parsed
select count(*) from book_summaries where reading_time_minutes is null;
-- expected: 0 or very low

-- source updated dates present
select count(*) from book_summaries where source_updated_at is null;
-- review if non-zero
```

### 7) Spot-check data quality

Manually inspect 5-10 diverse records:

- `atomic-habits` (normal, 2 categories)
- `04-hour-workweek` (leading number slug)
- `unfu-k-yourself` / actual slug from sitemap (punctuation)
- a biography/history/science title (category coverage)
- newest/oldest `sourceUpdatedAt`

For each, confirm:
- title/author match site
- description makes sense
- markdown bullets renderable
- cover URL resolves
- categories match page

### 8) Incremental rerun

```bash
bun run --filter @antirot/db ingest:littlerbooks --
```

Expected:
- most/all items skipped (0 created, 0 updated, ~221 skipped)
- fast (only sitemap fetch + DB lookups)

### 9) Failure handling check

Simulate a failure safely:
- use a bogus slug: `--slug definitely-not-real`
- expect exit code 1, clear error, no crash/corrupt rows

Optionally simulate timeout by setting very low `--timeout-ms 1` on a dry run.

## Performance expectations

- 221 pages, concurrency 2, delay 750ms: roughly 3-6 minutes depending on response times.
- DB upserts are negligible compared to network.
- Acceptable for a manual/on-demand ingestion script.

## Observability / run report

The final log should include:

```text
[ingest] done discovered=221 processed=221 created=221 updated=0 skipped=0 failed=0 durationMs=...
```

If any failures:
- print failed slugs and error summary
- rerun with `--slug <slug>` after fixing

## Rollback / recovery

- Re-run is safe (idempotent upserts).
- If schema is wrong: fix schema, migrate/push, rerun `--full`.
- If bad data was ingested: rerun after parser fix; upsert will overwrite.
- If you need a clean slate in dev only:
  ```sql
  truncate table book_summary_categories, book_summaries, categories restart identity cascade;
  ```
  (Only in dev; never blindly in prod.)

## Acceptance criteria

- Full run ingests current sitemap count with zero failures.
- Re-run is idempotent (no duplicates, minimal/no updates when unchanged).
- Spot checks confirm field correctness.
- Dry-run makes no writes.
- Non-zero exit on failures.

## Follow-ups after verification

- Add a small parser fixture test (prevents regressions).
- Consider scheduling (manual cron/GitHub Action/automation) only after the script is stable.
- Decide whether to expose ingestion via `turbo` pipeline or a standalone ops command.
- Add a lightweight README in `docs/scraping/` (repo copy) with runbook commands.
