# 04 — Parser

## Objective

Parse a single LittlerBooks summary into a normalized `ParsedSummary` record. Prefer the `.md` endpoint; fall back to HTML/JSON-LD when needed.

## Why `.md` first

The site publishes markdown copies (advertised in robots/llms): `https://littlerbooks.com/summary/<slug>.md`.

Example observed structure (`atomic-habits.md`):

```md
# Atomic Habits: An Easy & Proven Way to Build Good Habits & Break Bad Ones Summary

- Book author: James Clear
- Summary by: Littler Books
- Source: https://littlerbooks.com/summary/atomic-habits
- Reading time: 4.6 minutes
- Last updated: 2024-05-22
- Categories: [Productivity](https://littlerbooks.com/book-summaries/productivity), [Self-Help](https://littlerbooks.com/book-summaries/self-help)

## Book description

A proven and practical guide that offers a framework for building better habits and breaking bad ones.

## Bullet point summary and quotes

1. ...
```

This is stable, easy to parse, and already clean.

## Parser contract

```ts
export async function fetchAndParseSummary(
  item: DiscoveredSummary,
  opts: { timeoutMs: number; userAgent: string }
): Promise<ParsedSummary>
```

## Implementation

### 1) Primary: parse markdown

Fetch:

```ts
const mdUrl = `${SOURCE.baseUrl}/summary/${item.slug}.md`;
const md = await fetchText(mdUrl, opts);
return parseSummaryMarkdown(md, item);
```

`parseSummaryMarkdown(md, item)`:

- **Title:** first `# ` heading. Strip trailing ` Summary` when present.
  ```ts
  const title = h1.replace(/\s+Summary\s*$/i, "").trim();
  ```
- **Metadata lines:** parse `- Key: Value` lines near top.
  - `Book author:` => `author`
  - `Source:` => `sourceUrl` (prefer canonical)
  - `Reading time:` => parse float minutes (`4.6 minutes`)
  - `Last updated:` => parse `YYYY-MM-DD` to Date
  - `Categories:` => extract markdown links `[Name](/book-summaries/<slug>)`
- **Description:** content under `## Book description` until next `##`.
- **Content markdown:** content under `## Bullet point summary and quotes` until footer/EOF.
  - Keep as markdown.
  - Optionally trim the trailing citation/footer (`---` + “This summary is from Littler Books...”) from stored body, or keep it. Recommendation: **store body without the trailing site-citation footer** and keep `sourceUrl` separately; but be consistent.
- **Cover image:** not in `.md`; take from discovery (`image:loc`) or HTML fallback.

Suggested category parsing:

```ts
function parseCategories(line: string): { slug: string; name: string }[] {
  // matches [Productivity](https://littlerbooks.com/book-summaries/productivity)
  const re = /\[([^\]]+)\]\(([^)]+\/book-summaries\/([a-z0-9-]+))\)/g;
  return [...line.matchAll(re)].map((m) => ({ name: m[1].trim(), slug: m[3] }));
}
```

Suggested reading time parsing:

```ts
function parseReadingMinutes(v: string): number | undefined {
  const m = v.match(/([0-9]+(?:\.[0-9]+)?)/);
  return m ? Number(m[1]) : undefined;
}
```

### 2) Fallback: HTML + JSON-LD

Use when `.md` returns non-200, or required fields are missing.

Fetch HTML page and parse:
- JSON-LD block: `<script type="application/ld+json">...`
  - `Article.headline` / `name`
  - `Book.author.name` or `author`
  - `Article.description`
  - `Article.datePublished` / `dateModified`
  - `Article.timeRequired` (`PT4M36S`) -> minutes
  - `Article.articleSection` / category breadcrumb
  - `image.url`
- Meta fallbacks:
  - `og:title`, `og:description`, `og:image`, `article:modified_time`
  - canonical link
- DOM fallback (only if JSON-LD missing): `h1#summary-page-title`, `.author`, `.serif.content`, category links.

JSON-LD parsing approach:
- extract `<script type="application/ld+json">` blocks with regex
- `JSON.parse` each
- find objects by `@type` (`Article`, `Book`, `BreadcrumbList`)

This avoids adding a full HTML parser dependency. Add `cheerio` only if DOM parsing becomes necessary.

### 3) Merge strategy

```ts
const fromMd = tryParseMd(...);
const fromHtml = needsFallback(fromMd) ? await parseHtml(...) : undefined;
return mergeParsed(fromMd, fromHtml, item);
```

Precedence:
- `slug`: from discovery URL
- `sourceUrl`: canonical from md/html/discovery
- `title/author/description/contentMarkdown`: md, then HTML
- `readingTimeMinutes`: md, then JSON-LD ISO duration
- `sourceUpdatedAt`: sitemap lastmod or md/html date (pick most specific/recent; be consistent)
- `coverImageUrl`: sitemap image, then JSON-LD/og:image
- `categories`: md, then breadcrumb/links

### 4) Validation

Throw/mark failed when required fields are missing:
- `slug`, `sourceUrl`, `title`, `author`, `contentMarkdown`

Warn (but allow) when missing:
- `description`, `readingTimeMinutes`, `sourceUpdatedAt`, `categories`, `coverImageUrl`

Also guard against empty markdown body (e.g. paywall page or fetch error returning HTML).

```ts
if (!parsed.contentMarkdown || parsed.contentMarkdown.length < 50) {
  throw new Error(`Parsed content too short for ${parsed.slug}`);
}
```

## Handling edge cases

- **Title contains colon/quotes/HTML entities:** decode basic entities from HTML fallback; markdown is usually plain text.
- **Non-ASCII names/authors:** preserve UTF-8.
- **Multiple authors:** keep as source string (`"Thomas J. Stanley and William D. Danko"`).
- **Category name mismatch/rename:** use slug as key; update name on upsert.
- **Missing `.md` for future pages:** HTML fallback covers it.
- **Trailing footer in `.md`:** strip the final `---` citation block if desired:
  ```ts
  contentMarkdown = contentMarkdown.replace(/\n---\n+This summary is from Littler Books[\s\S]*$/i, "").trim();
  ```

## Test strategy

Create parser fixtures from real pages (saved locally during development, not committed if large/unwanted):
- `atomic-habits.md` (normal)
- one page with multiple categories
- one page with unusual punctuation in title

Unit tests for pure functions:
- `parseSummaryMarkdown`
- `parseCategories`
- `parseReadingMinutes`
- `parseIsoDuration` (for `PT4M36S`)

Manual spot checks:
```bash
bun run --filter @antirot/db ingest:littlerbooks -- --dry-run --slug atomic-habits
bun run --filter @antirot/db ingest:littlerbooks -- --dry-run --slug 48-laws-of-power
```

## Acceptance criteria

- Parses `atomic-habits` into all required fields.
- Categories are extracted as slugs+names.
- Reading time `4.6` parsed correctly.
- Content markdown contains bullet list, not HTML nav/footer junk.
- Fallback works when `.md` is unavailable (simulate by forcing HTML path).
- No paywalled content is extracted.

## Risks

- **Markdown format drift:** parser should be section-based, not line-number-based.
- **HTML fallback fragility:** isolate selectors/JSON-LD parsing; prefer JSON-LD over DOM.
- **Entity decoding:** needed mainly for HTML path; keep minimal.
- **Large/odd pages:** guard with content-length sanity checks.
