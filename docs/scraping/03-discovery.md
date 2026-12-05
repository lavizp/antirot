# 03 — Discovery

## Objective

Build the discovery step that returns the canonical list of LittlerBooks summary pages to ingest, using `sitemap.xml` as the primary source.

## Why sitemap-first

Verified facts:
- `https://littlerbooks.com/sitemap.xml` lists 221 summary URLs with `<lastmod>` and `<image:loc>`.
- It is authoritative and complete (matches the site’s stated 221 summaries).
- It avoids crawling/paginating the homepage and avoids brittle HTML list parsing.
- `lastmod` enables incremental runs.

Fallbacks (only if sitemap fails or is missing fields): `sitemap.txt`, `llms.txt` link extraction, or homepage HTML crawl. Not needed for v1.

## Inputs / outputs

Input: `IngestOptions` (`slug`, `limit`, `full`).

Output: `DiscoveredSummary[]`:

```ts
interface DiscoveredSummary {
  slug: string;          // "atomic-habits"
  sourceUrl: string;     // "https://littlerbooks.com/summary/atomic-habits"
  sourceUpdatedAt?: Date; // from <lastmod>
  coverImageUrl?: string; // from <image:loc>
}
```

## Implementation

### 1) Fetch sitemap

`fetch.ts` helper (minimal v1, hardened in step 6):

```ts
export async function fetchText(url: string, opts: { timeoutMs: number; userAgent: string }) {
  const res = await fetch(url, {
    headers: {
      "user-agent": opts.userAgent,
      "accept": "application/xml,text/xml,text/plain,*/*",
    },
    signal: AbortSignal.timeout(opts.timeoutMs),
  });
  if (!res.ok) throw new Error(`GET ${url} failed: ${res.status} ${res.statusText}`);
  return await res.text();
}
```

### 2) Parse sitemap XML

Use a small XML parser dependency or a simple targeted parser.

Options:
- **`fast-xml-parser`** (lightweight, common) — recommended if adding a dep is acceptable.
- **Regex / string scan** — acceptable because sitemap structure is simple and controlled, but be careful.
- **`DOMParser`** is not built into Bun/Node by default.

Recommended: add `fast-xml-parser` to `packages/db` devDependencies (or dependencies) only if needed. Alternatively, parse with a small purpose-built function since the format is stable:

```ts
function extractLocs(xml: string): { loc: string; lastmod?: string; image?: string }[] {
  // parse <url> blocks; extract <loc>, <lastmod>, <image:loc>
}
```

A robust-but-small approach:
- split by `<url>` / `</url>` blocks
- extract first `<loc>...</loc>`, `<lastmod>...</lastmod>`, `<image:loc>...</image:loc>` via regex
- decode XML entities (`&amp;` etc.) if present

Given this is a controlled sitemap, this is safe enough. If you prefer a proper parser, add a dependency explicitly.

### 3) Filter and normalize

```ts
const SUMMARY_RE = /^https:\/\/littlerbooks\.com\/summary\/([a-z0-9-]+)\/?$/;

export function parseSitemap(xml: string): DiscoveredSummary[] {
  return extractUrlBlocks(xml)
    .map((b) => {
      const loc = b.loc?.trim();
      const m = loc?.match(SUMMARY_RE);
      if (!m) return null;
      return {
        slug: m[1],
        sourceUrl: `https://littlerbooks.com/summary/${m[1]}`,
        sourceUpdatedAt: b.lastmod ? new Date(b.lastmod) : undefined,
        coverImageUrl: b.image?.trim(),
      } satisfies DiscoveredSummary;
    })
    .filter((v): v is DiscoveredSummary => v !== null)
    .sort((a, b) => a.slug.localeCompare(b.slug));
}
```

Rules:
- Only include `/summary/<slug>` URLs.
- Normalize to canonical URL without trailing slash.
- Dedupe by slug (defensive).
- Sort for stable logs/tests.

### 4) Apply CLI filters

```ts
export async function discoverSummaries(options: IngestOptions): Promise<DiscoveredSummary[]> {
  if (options.slug) {
    // single-item mode: no sitemap fetch required, but optionally still fetch to get lastmod
    return [{
      slug: options.slug,
      sourceUrl: `${SOURCE.baseUrl}/summary/${options.slug}`,
    }];
  }

  const xml = await fetchText(SOURCE.sitemapUrl, { timeoutMs: DEFAULTS.timeoutMs, userAgent: DEFAULTS.userAgent });
  let items = parseSitemap(xml);

  if (options.limit && options.limit > 0) items = items.slice(0, options.limit);

  return items;
}
```

Consideration: in `--slug` mode, optionally still consult sitemap for `lastmod`/cover URL (cheap, one request). Not required.

### 5) Validation / sanity checks

After parsing:
- If `items.length === 0`, throw (sitemap format changed or fetch returned wrong content).
- Log discovered count.
- Optionally warn if count is unexpectedly low (< 100) as a guardrail.

## Test strategy

- Save a small sitemap fixture (2-3 url entries) under a test fixture location (if tests are added) or inline in a quick script.
- Unit-test `parseSitemap` with:
  - normal entry with `lastmod` + `image:loc`
  - entry without image
  - non-summary URL (should be excluded)
  - duplicate slug (should dedupe)

Example fixture:

```xml
<urlset>
  <url>
    <loc>https://littlerbooks.com/summary/atomic-habits</loc>
    <lastmod>2024-05-22</lastmod>
    <image:image><image:loc>https://littlerbooks.com/summary-files/atomic-habits-lg.jpg</image:loc></image:image>
  </url>
  <url><loc>https://littlerbooks.com/about</loc></url>
</urlset>
```

## Acceptance criteria

- Discovery returns 221 items against the live sitemap (manual verification).
- Every item has valid `slug` and canonical `sourceUrl`.
- `sourceUpdatedAt` populated when `<lastmod>` exists.
- `--slug atomic-habits` returns exactly one item.
- `--limit 10` returns 10 items.

## Risks

- **Sitemap format drift:** keep parser tolerant (ignore unknown tags).
- **Cloudflare/anti-bot:** unlikely for plain GET with a normal User-Agent, but handle non-200 clearly.
- **Relative URLs:** not expected, but normalize defensively.
- **Missing lastmod:** treat as undefined; incremental mode should then refetch/compare by other means.
