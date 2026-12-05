# 06 — Robustness and CLI

## Objective

Make the ingestion script reliable, polite, observable, and safe to operate from the command line.

## CLI behavior

### Final args

| Flag | Type | Default | Description |
|---|---|---:|---|
| `--slug <slug>` | string | - | Ingest one summary only |
| `--limit <n>` | number | - | Process at most N discovered items |
| `--full` | boolean | false | Ignore incremental skip logic |
| `--dry-run` | boolean | false | Parse/report only, no DB writes |
| `--concurrency <n>` | number | 2 | Max concurrent item workers |
| `--delay-ms <n>` | number | 750 | Delay before/after each request per worker |
| `--timeout-ms <n>` | number | 15000 | Per-request timeout |
| `--max-retries <n>` | number | 3 | Retry count for transient failures |
| `--help` | boolean | false | Show usage |

Validation:
- `concurrency >= 1` and reasonable max (e.g. 5)
- `delayMs >= 0`
- `limit >= 1` when provided
- `slug` matches `/^[a-z0-9-]+$/`
- unknown args => error with help

### Help output

Print usage and examples:

```text
Usage: bun run --filter @antirot/db ingest:littlerbooks -- [options]

Examples:
  ... ingest:littlerbooks -- --dry-run --slug atomic-habits
  ... ingest:littlerbooks -- --limit 10
  ... ingest:littlerbooks -- --full
```

## HTTP robustness

### Request wrapper

Centralize in `fetch.ts`:

```ts
export async function fetchText(url: string, opts: FetchOpts): Promise<string> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= opts.maxRetries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          "user-agent": opts.userAgent,
          "accept": "text/html,application/xml,text/markdown,text/plain,*/*",
          "accept-language": "en-US,en;q=0.9",
        },
        signal: AbortSignal.timeout(opts.timeoutMs),
      });

      if (res.status === 429 || (res.status >= 500 && res.status <= 599)) {
        throw new RetryableHttpError(url, res.status);
      }
      if (!res.ok) {
        throw new HttpError(url, res.status);
      }
      return await res.text();
    } catch (err) {
      lastErr = err;
      if (attempt >= opts.maxRetries || !isRetryable(err)) break;
      const backoff = Math.min(30_000, 500 * 2 ** attempt) + jitter(250);
      console.warn(`[http] retry ${attempt + 1}/${opts.maxRetries} ${url} in ${backoff}ms`, String(err));
      await sleep(backoff);
    }
  }
  throw lastErr;
}
```

Rules:
- Retry: network errors, timeouts, 429, 5xx.
- Do not retry: 400/401/403/404 (except maybe 408) — mark item failed.
- Exponential backoff + jitter.
- Respect `Retry-After` header when present on 429.

### Politeness

- Default concurrency 2.
- Delay 750ms between requests (plus small jitter) per worker.
- Explicit User-Agent with project name.
- Do not hammer: 221 pages * ~1s = ~4 minutes, acceptable.
- Only fetch public pages already allowed by `robots.txt`.

### Timeout

Use `AbortSignal.timeout(timeoutMs)` per request. Also consider an overall run timeout only if needed (not required).

## Logging

Keep logs plain and grep-friendly (no noisy separators):

```text
[ingest] start mode=incremental dryRun=false concurrency=2 delayMs=750
[discover] summaries=221
[skip] atomic-habits reason=unchanged lastmod=2024-05-22
[ok] atomic-habits created categories=2
[ok] deep-work updated categories=1
[fail] some-slug error=GET ... failed: 404
[ingest] done discovered=221 processed=220 created=10 updated=5 skipped=205 failed=1 durationMs=...
```

Optionally emit a final JSON summary line for machine parsing:

```ts
console.log(JSON.stringify({ event: "ingest_complete", ...stats }));
```

## Error handling policy

- **Fatal errors** (exit 1 immediately):
  - invalid CLI args
  - cannot connect to DB
  - sitemap fetch/parse fails
  - Prisma client init/env missing
- **Per-item errors** (continue):
  - summary fetch/parse/upsert fails
  - record slug + error message in stats
- **Final exit code**:
  - `0` if no fatal error and `failed === 0`
  - `1` if any item failed or fatal error

This makes CI/manual runs detect partial failure.

## Small internal utilities

```ts
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const jitter = (ms: number) => Math.floor(Math.random() * ms);
```

Simple worker pool (no dep):

```ts
export async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await worker(items[i], i);
    }
  }));
  return results;
}
```

Note: if you want strict politeness globally (not per worker), use a shared rate limiter / queue. For this site, per-worker delay is enough.

## Graceful shutdown

Handle `SIGINT`/`SIGTERM`:
- set a `stopping` flag
- stop scheduling new items
- allow in-flight item to finish
- disconnect Prisma
- print partial stats

Minimal approach:

```ts
let stopping = false;
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => { stopping = true; console.log(`[ingest] ${sig} received, stopping...`); });
}
```

## Security / safety

- Never log `DATABASE_URL` or secrets.
- Do not fetch non-littlerbooks URLs except explicit known asset URLs from sitemap if you later add image download (and even then validate host).
- Validate slug to prevent path injection (`../` etc.) before building URLs.
- Use parameterized Prisma APIs only (already default).

## Acceptance criteria

- `--help` prints usage and exits 0.
- Bad args exit 1 with clear message.
- Transient 5xx is retried; 404 fails item without retry loop.
- Concurrency and delay options are respected.
- SIGINT stops gracefully with partial summary.
- Logs show per-item outcome and final totals.

## Manual test cases

```bash
# help
bun run --filter @antirot/db ingest:littlerbooks -- --help

# single dry run
bun run --filter @antirot/db ingest:littlerbooks -- --dry-run --slug atomic-habits

# invalid slug
bun run --filter @antirot/db ingest:littlerbooks -- --slug ../bad

# limited real run
bun run --filter @antirot/db ingest:littlerbooks -- --limit 3

# full run
bun run --filter @antirot/db ingest:littlerbooks -- --full
```
