# Web search and fetch

Two tools from this package, available in every project:

| Tool | What it does |
|---|---|
| `web_search` | Searches the web, returns titles/URLs/snippets. Backends: SearXNG, Brave, Tavily, DuckDuckGo. |
| `web_fetch` | Fetches one URL and returns readable text (HTML converted, redirects followed, size-capped). |

## Backends

Tried in order until one answers. The default order is SearXNG → Brave → Tavily → DuckDuckGo, because
SearXNG is the one that needs no key and the one that can serve classic Google results.

| Backend | Needs | Notes |
|---|---|---|
| `searxng` | `SEARXNG_URL` | Your own instance, JSON API. Aggregates google/bing/qwant/wikipedia in one call and labels each hit with its engine. |
| `brave` | `BRAVE_API_KEY` | Brave Search API, free tier. Clean JSON, 1 request/s. |
| `tavily` | `TAVILY_API_KEY` | Tavily, free tier, AI-oriented summaries. |
| `duckduckgo` | nothing | Scrapes `html.duckduckgo.com`. Works with zero setup and gets rate-limited when used hard. |

Reorder or disable with `HUMBEL_PI_SEARCH_BACKENDS`, e.g. `HUMBEL_PI_SEARCH_BACKENDS=brave,duckduckgo`. An
unknown name in the list is reported in the tool output, not silently dropped.

## Configuration

Environment variables, or `~/.pi/agent/search.env` — a file of `KEY=value` lines, read at extension load,
where real environment variables win.

| Variable | Meaning |
|---|---|
| `SEARXNG_URL` | Base URL of your SearXNG instance, e.g. `http://127.0.0.1:8888`. |
| `BRAVE_API_KEY` / `TAVILY_API_KEY` | Provider keys. |
| `HUMBEL_PI_SEARCH_BACKENDS` | Backend order, comma separated. |
| `HUMBEL_PI_SEARCH_LANG` | SearXNG `language` parameter, e.g. `de` or `en-US`. |
| `HUMBEL_PI_SEARCH_TIMEOUT_MS` | Per-backend deadline in ms (default 8000). |
| `HUMBEL_PI_FETCH_TIMEOUT_MS` | `web_fetch` deadline in ms (default 20000). |

Why a file as well as the environment: a **sandboxed** pi has an environment frozen at `sbx create` time, so
a variable you export later never arrives. `tools/sbx-pi.sh` writes `~/.pi/agent/search.env` into the
sandbox and rewrites a loopback `SEARXNG_URL` to `host.docker.internal`, which is where a host-side
container is reachable from inside.

## SearXNG in Docker (the no-key setup)

```bash
# 1. a settings file that turns the JSON API on
mkdir -p ~/.pi/agent/searxng
cat > ~/.pi/agent/searxng/settings.yml <<'YAML'
use_default_settings: true
server:
  secret_key: "change-me-64-hex-chars"
  limiter: false
search:
  formats:
    - html
    - json
  safe_search: 0
YAML

# 2. run it, loopback only
docker run -d --name searxng --restart unless-stopped \
  -p 127.0.0.1:8888:8080 \
  -v ~/.pi/agent/searxng/settings.yml:/etc/searxng/settings.yml:ro \
  searxng/searxng

# 3. point the extension at it
printf 'SEARXNG_URL=http://127.0.0.1:8888\n' >> ~/.pi/agent/search.env
```

Then restart pi (`/reload` is enough for the extension, but a fresh process picks up `search.env`).

Check it by hand:

```bash
curl -s 'http://127.0.0.1:8888/search?q=test&format=json' | head -c 200
```

### Classic Google results

SearXNG's `google cse` engine is enabled by default and serves Google Programmable Search results (whole-web)
with no API key. `web_search({ query, engines: "google cse" })` restricts to it.

Do **not** use the plain `google` engine: it ships `disabled: true` in the image's settings and Google answers
it with HTTP 403. If you want Google through the official API instead, create a Programmable Search Engine
with "search the entire web" and set `GOOGLE_API_KEY`/`GOOGLE_CSE_ID` — that route is not implemented here.

Note: SearXNG ignores an engine name it does not recognise and searches everything instead. The `goc` shortcut
is not a name. When a filter was not applied, the tool says so in its output.

## What "honest failures" means here

| Situation | Output |
|---|---|
| DuckDuckGo rate-limits you (HTTP 202 + anti-bot page) | `DuckDuckGo served its anti-bot challenge page (rate-limited)` — *not* "no results" |
| DuckDuckGo changes its HTML | `DuckDuckGo returned an unrecognised layout (0 results parsed)` |
| A backend returned nothing and the next one worked | the winner plus `Note: brave: no results` |
| A key is wrong | `Note: brave: Brave API 401 Unauthorized` |
| Everything failed | `all search backends failed — searxng: no results; duckduckgo: …` |
| SearXNG has no JSON format enabled | `SearXNG 403 Forbidden — json format not enabled, or the limiter blocked it (see settings.yml)` |
| Every backend hits its deadline | `search timed out (all backends, 8s each)` |

## web_fetch behaviour

- `example.com/docs` is accepted (https:// is assumed); only http and https are allowed.
- Redirects are followed manually, max 5 hops, and the final URL is reported.
- Content types: `text/html` → extracted text, `text/*` → as-is, `application/json` → pretty-printed,
  anything else → refused by name (`content-type "application/pdf" is not text`).
- The body is read through a streaming **5 MB cap** — a huge page is never buffered.
- Extracted text is capped at 8 000 chars by default (`max_chars`, ceiling 50 000) with an explicit
  `[truncated — N more characters]` marker. `raw: true` skips extraction.
- Pages are cached for 30 minutes; `web_search` results for 10.

## Troubleshooting

| Symptom | Cause |
|---|---|
| `SearXNG 403 Forbidden` | `formats: [html, json]` missing in `settings.yml`, or the limiter is on. |
| `SearXNG returned non-JSON` | Same as above: the instance answered with the HTML search page. |
| `engines="…" was not applied` | The engine name is unknown to that instance (shortcuts are not names). |
| Everything fails with no `SEARXNG_URL` set | DuckDuckGo is rate-limiting this IP. Wait, or run the container. |
| Searches in a sandbox still use DuckDuckGo | The sandbox has no `~/.pi/agent/search.env`; re-run `bin/sbxpi` for that sandbox. |

## Tests

Offline, no network — `globalThis.fetch` is replaced with a router:

```bash
npx tsx tools/test-web-search.ts   # chain, DDG parsing, challenge pages, retry, cache, engines=, order
npx tsx tools/test-web-fetch.ts    # extraction, redirects, caps, charset, cache, content-type refusals
```
