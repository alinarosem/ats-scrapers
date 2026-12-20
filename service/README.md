# ats-scrapers API + testbench

A small HTTP service around the `ats_scrapers` library. It takes a public
careers URL, detects the ATS behind it, scrapes the board's postings and
returns them as JSON in the library's canonical `Job` schema. A static
testbench (vanilla HTML/JS + Tailwind) is served from the same app.

Everything lives in `service/` and touches no upstream file, so changes from
the source repository can be merged cleanly (see "Fork strategy" below).

## Layout

```
service/
  api.py             FastAPI app: auth, scraping, static testbench
  requirements.txt   service + scraper runtime dependencies
  Dockerfile         image used by Coolify (build from the repo root)
  tests/
    test_api.py      dependency call-out behaviour
  web/
    index.html       testbench markup
    app.js           testbench logic (vanilla JS)
    input.css        Tailwind entry point
    tailwind.config.js
    app.css          compiled Tailwind output (committed)
    favicon.svg
```

## API

### Auth

Every `/api/*` scrape endpoint needs a key, sent as either header:

```
X-API-Key: <key>
Authorization: Bearer <key>
```

Keys are configured on the server with `ATS_API_KEYS` (comma-separated, so
keys can be rotated without downtime). `GET /api/validate` checks a key.

### `POST /api/scrape`

```bash
curl -s https://ats.aperif.com/api/scrape \
  -H 'Content-Type: application/json' \
  -H "X-API-Key: $ATS_API_KEY" \
  -d '{"url": "https://jobs.ashbyhq.com/linear"}'
```

Body fields:

| field                  | type    | default | meaning                                              |
| ---------------------- | ------- | ------- | ---------------------------------------------------- |
| `url`                  | string  | —       | public careers page URL (required)                    |
| `include_descriptions` | boolean | `true`  | fetch each posting's detail page for its description |
| `limit`                | integer | `null`  | return at most N postings (all are still scraped)     |

Success response:

```json
{
  "ok": true,
  "request_id": "69873f8466e2",
  "source_url": "https://jobs.ashbyhq.com/linear",
  "ats": "ashby",
  "slug": "linear",
  "count": 32,
  "total_count": 32,
  "duration_ms": 662,
  "library_version": "0.4.0",
  "include_descriptions": false,
  "warnings": [],
  "jobs": [{ "global_id": "ashby:…", "title": "…", "company": "…", "…": "…" }]
}
```

`warnings` holds the library's own warnings for this scrape (capped at 25).
When one of them points at an optional dependency that is not installed,
the response also carries `missing_dependencies` (e.g. `["httpcloak"]`), so
an incomplete result is never silent.

Errors always use one shape, with an HTTP status that matches the `code`:

```json
{
  "ok": false,
  "request_id": "…",
  "error": { "code": "unrecognized_url", "message": "…", "hint": "…" }
}
```

| status | code               | when                                              |
| ------ | ------------------ | ------------------------------------------------- |
| 400    | `invalid_url`      | not an absolute public http(s) URL                 |
| 401    | `unauthorized`     | missing or wrong API key                           |
| 422    | `unrecognized_url` | no supported ATS matches the URL                   |
| 429    | `rate_limited`     | per-key rate limit exceeded (see `Retry-After`)    |
| 502    | `scrape_failed`    | the ATS errored, blocked us, or the board is empty |
| 504    | `timeout`          | the scrape exceeded `ATS_SCRAPE_TIMEOUT`           |

When a failure involves an optional dependency, `error.dependencies` lists
it and `error.hint` says to investigate enabling it.

### Optional scraping dependencies

The image installs the lightweight scraper stack only (see
`requirements.txt`). `httpcloak`, `cloakbrowser` and `playwright` are
optional: they help with load balancers that block plain HTTP clients and
with browser-backed boards. The API never hides their absence:

- an error caused by one of them gets a hint naming it and the fix;
- a scrape that skipped work because of one returns `missing_dependencies`
  next to its `warnings`, and the testbench shows an amber notice.

To enable them, add the packages to `service/requirements.txt` (the browser
stack also needs Chromium's system libraries in the `Dockerfile`) and
redeploy.

### Other routes

- `GET /health` — public liveness probe (`{"status": "ok", …}`).
- `GET /api` — service information.
- `GET /api/validate` — key check.
- `GET /api/docs` — interactive OpenAPI docs.
- `GET /` — the testbench.

## Configuration

| env var                      | default | meaning                                          |
| ---------------------------- | ------- | ------------------------------------------------ |
| `ATS_API_KEYS`               | —       | comma-separated accepted API keys (required)      |
| `ATS_SCRAPE_TIMEOUT`         | `120`   | seconds before a scrape is abandoned             |
| `ATS_MAX_CONCURRENT`         | `4`     | scrapes allowed to run at once                   |
| `ATS_RATE_LIMIT_PER_MINUTE`   | `30`    | requests per minute per key (`0` disables)        |
| `ATS_CORS_ORIGINS`           | `*`     | comma-separated browser origins allowed           |
| `PORT`                       | `3000`  | port uvicorn listens on                          |

`ATS_API_KEYS` is the only required variable; the app refuses every request
without it.

## Local development

From the repository root (Python ≥ 3.11.5):

```bash
python -m venv .venv && . .venv/bin/activate
pip install -e .
pip install -r service/requirements.txt
export ATS_API_KEYS=ats_dev_key
python -m uvicorn service.api:app --reload --port 3000
```

Open http://127.0.0.1:3000/ and paste the key into the testbench.

### Rebuilding the Tailwind CSS

`service/web/app.css` is compiled and committed, so the Docker image needs no
Node toolchain. After changing classes in `index.html` or `app.js`:

```bash
cd service/web
npx --yes tailwindcss@3.4.17 -c tailwind.config.js -i input.css -o app.css --minify
```

## Docker

Build from the repository root (the Dockerfile needs the library sources):

```bash
docker build -f service/Dockerfile -t ats-scrapers-api .
docker run --rm -p 3000:3000 -e ATS_API_KEYS=ats_dev_key ats-scrapers-api
```

Coolify uses base directory `/` and Dockerfile location `/service/Dockerfile`,
with health check `GET http://127.0.0.1:3000/health`.

Notes on the image:

- Browser-backed scrapers (Tesla, Meta, some Avature boards) may be skipped:
  the image omits `cloakbrowser`, `playwright` and `httpcloak`. The API
  reports this rather than hiding it (see "Optional scraping dependencies").
- `ATS_API_KEYS` is injected by Coolify, never baked into the image.

## Fork strategy

This repository is a fork of `kalil0321/ats-scrapers` and may later be
detached again. To keep upstream merges painless, this service follows one
rule: **only new files, no edits to upstream files**. Nothing outside
`service/` is modified, so pulling upstream changes is a normal merge. If an
upstream change ever makes a change here necessary, it should be isolated in
its own commit with a note explaining why.
