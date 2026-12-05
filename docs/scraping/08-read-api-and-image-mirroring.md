# 08 — Read API and Image Mirroring

## Objective

Make ingested data usable by the app and define the follow-up path for asset durability (image mirroring). This step comes after ingestion is verified.

## Part A — Read/query surface (app integration)

The web app currently has no data routes/UI for summaries. Once data is ingested, expose minimal read access.

### 1) DB query helpers (`packages/db`)

Add query functions in `packages/db/src/queries/book-summaries.ts` (or similar):

```ts
import type { Database } from "../index";

export async function listBookSummaries(db: Database, opts?: {
  categorySlug?: string;
  limit?: number;
  offset?: number;
  q?: string;
}) {
  return db.bookSummary.findMany({
    where: {
      ...(opts?.categorySlug ? { categories: { some: { category: { slug: opts.categorySlug } } } } : {}),
      ...(opts?.q ? {
        OR: [
          { title: { contains: opts.q, mode: "insensitive" } },
          { author: { contains: opts.q, mode: "insensitive" } },
          { description: { contains: opts.q, mode: "insensitive" } },
        ],
      } : {}),
    },
    include: { categories: { include: { category: true } } },
    orderBy: [{ sourceUpdatedAt: "desc" }, { title: "asc" }],
    take: opts?.limit ?? 50,
    skip: opts?.offset ?? 0,
  });
}

export async function getBookSummaryBySlug(db: Database, slug: string) {
  return db.bookSummary.findUnique({
    where: { source_slug: { source: "LITTLERBOOKS", slug } },
    include: { categories: { include: { category: true } } },
  });
}

export async function listCategories(db: Database) {
  return db.category.findMany({
    orderBy: { name: "asc" },
    include: { _count: { select: { summaries: true } } },
  });
}
```

Export them from package entrypoints as appropriate for the repo's conventions.

Notes:
- Use Prisma's generated compound-unique key name; confirm after generation.
- Add pagination (`limit/offset`) from day one to avoid unbounded list queries.
- For search, `contains` is enough for 221 rows. Postgres full-text can come later.

### 2) Web app usage (`apps/web`)

`apps/web/src/services.ts` already creates `db`. Add server-side usage in route handlers/pages:

- `app/summaries/page.tsx` — list summaries (server component) with optional category filter.
- `app/summaries/[slug]/page.tsx` — detail page by slug.
- Optional API route: `app/api/summaries/route.ts` for client-side fetch/search.

Example (server component):

```ts
import { db } from "@/services";
import { listBookSummaries } from "@antirot/db/queries/book-summaries"; // adjust path

export default async function SummariesPage() {
  const summaries = await listBookSummaries(db, { limit: 50 });
  return (/* render */);
}
```

Keep rendering simple initially (title, author, description, categories, source link).

### 3) Content rendering

- `contentMarkdown` is stored as markdown. Render safely:
  - use a markdown renderer already acceptable in the stack, or render as preformatted/plain initially.
  - sanitize HTML if using raw markdown-to-HTML.
- Always show attribution/source link to LittlerBooks (`sourceUrl`).

### 4) Type safety

- Reuse Prisma-generated types via `@antirot/db` exports.
- Do not hand-roll duplicate interfaces in the web app unless needed for API boundaries.

## Part B — Image mirroring (defer, design now)

### v1 (recommended now)

Store remote `coverImageUrl` as-is (e.g. `https://littlerbooks.com/summary-files/atomic-habits-lg.jpg`).

Pros: zero infra, simple.
Cons: dependency on remote host, potential hotlinking/CORS/rate concerns.

Mitigations:
- Use `next/image` remotePatterns config if using Next image optimization.
- Keep original URL in DB so mirroring can backfill later.

### v2 (optional later)

Mirror covers to controlled storage.

Design:
- Add fields: `coverImageSourceUrl`, `coverImageStoredUrl`, `coverImageStorageKey`, `coverImageChecksum` (nullable).
- During ingest (or a separate `ingest:images` pass):
  1. download image with same politeness/retry rules
  2. validate content-type/size (allow jpeg/png/webp only, max size cap)
  3. compute checksum (sha256)
  4. upload to S3/R2/Vercel Blob/local static storage
  5. store stored URL/key
- Keep operation idempotent by checksum/key (`summaries/<slug>.<ext>`).

Do not couple image download failures to summary text ingestion; treat as a secondary pass.

### Next.js remote image config (if using remote URLs)

In `apps/web/next.config.*`:

```ts
images: {
  remotePatterns: [{ protocol: "https", hostname: "littlerbooks.com" }],
}
```

Only add if the UI uses `next/image`.

## Part C — Operational follow-ups

- **Runbook:** put a short run command reference in `docs/scraping/README.md` (repo) after plan-mode work is implemented.
- **Scheduling:** optional. For 221 pages, manual/on-demand is fine. If scheduled, run incremental daily/weekly and alert on non-zero exit.
- **Source updates:** sitemap `lastmod` supports incremental refresh.
- **Legal/attribution:** keep source URL visible in UI and retain attribution metadata.
- **Observability:** if ingests become regular, add `IngestRun` table (from step 1 optional model).

## Acceptance criteria

- App can list and display ingested summaries from DB.
- Detail page loads by slug.
- Source attribution is visible.
- Remote images render (or graceful fallback) with approved remote pattern.
- Image mirroring remains optional and does not block text ingestion.

## Risks

- **Remote image breakage:** acceptable in v1; monitor.
- **Markdown rendering XSS:** sanitize/limit raw HTML.
- **Large list rendering:** paginate.
- **Name collisions in routes:** `/summaries` route should not conflict with existing app routes.
- **License/terms:** confirm before public redistribution; internal indexing is lower risk.
