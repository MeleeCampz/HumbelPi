# Changelog

## 0.4.3 — 2026-11-29

### Plan review, implementing feedback, and a real archive (#21, #23)

- **👀 Review the full plan first, in FILE mode too** (#21). The pinned markdown opens in the same
  `/plan view` overlay the console plan uses — read-only, because the file is the human's document — and
  `esc` returns to the same Approve / Keep planning / Pause / Exit list. Only the exact Approve row still
  implements.
- **The working indicator follows the plan** (#21). While an approved console plan is implemented the
  spinner reads `implementing #7 (7/12) — …`, re-derived from the document on every `plan_doc` write so
  it cannot disagree with the panel; it is cleared when the plan settles.
- **Completion is recapped** (#21). The `✅ Plan complete` notice now names steps done/dropped and how
  many files the run wrote (edit/write targets are recorded while executing, in memory).
- **A deeper, durable archive** (#23). Every retired console plan is written to
  `.pi/plans/<date>-<slug>.md` (`extensions/lib/plan-archive.ts`), session state keeps the newest 10
  (`planDocHistory`, with `planDocPrevious` still naming the newest for compatibility), and
  `/plan view last [n]` / `/plan export last [n] [file]` walk back through them. Retiring never
  overwrites a same-minute file.
- **A fresh console start offers the archive back** (#23): with an archived plan present, `/plan tui`
  asks whether to start fresh or bring the archived plan back as the current one (removing it from the
  archive). A half-finished draft is still never retired — starting never destroys work in progress.
- Tests: `tools/test-plan-archive.ts` (9 checks) and new history checks in `tools/test-plan-state.ts`
  (182 total). `tsc` clean, all 14 suites green.

## 0.4.2 — 2026-11-29

### Multi-line answers in the free-text dialogs (#26)

- **The `ask_user` "Other" box and the plan-feedback box now take line breaks.** They were built on
  pi-tui's single-line `Input`, which has no newline binding at all — so `shift+enter` was swallowed
  (or, under kitty, inserted as text) and pressing `enter` submitted. Worse, `Input.handlePaste()`
  *deletes* every `\n`, so a pasted multi-line answer — and a draft restored through the same path after
  `esc` — collapsed into one line.
- **`shift+enter` / `ctrl+j` insert a newline** (pi's own `tui.input.newLine` convention, the same keys
  the main editor uses); `enter` alone still submits, `esc` still returns to the option list with the
  draft, `ctrl+c` still cancels (`#3`). `up`/`down` move between lines, `home`/`end` are scoped to the
  current line, `backspace` at a line start joins the two lines.
- **Single-line values stay byte-for-byte unchanged**: `extensions/lib/dialog-input.ts` still routes them
  through pi-tui's own renderer, so nothing about the old box moved. Once the value holds a line break it
  renders one row per line (per-line horizontal scroll, fake cursor on the caret row) and paints a
  selection across rows with the same scroll-aware column math.
- Tests: `tools/test-dialog-select.ts` section 14 (22 checks) — newline insertion, bracketed-paste and
  draft preservation, vertical and line-edge movement, cross-line selection and copy, dialog submit, hint
  line. `tsc` clean, all 13 suites green.

## 0.4.1 — 2026-11-29

### Ask user: read the plan while the question is up (#47)

- **A row in the `ask_user` list: `📋 Read the current plan`.** Half of the reason a dialog is annoying is
  that it takes the keyboard away exactly when you need to look something up; the plan is the one document
  the answer usually depends on. Choosing the row opens the plan in the read-only overlay (the same screen
  `/plan view` uses) and `esc` returns to the same question with the draft intact. It is an *interlude*, not
  an answer: it never resolves the tool call, so a stray `enter` on it cannot pick anything. Offered only
  when a plan exists — live console plan, the archive, or a pinned plan file with content — and re-checked on
  every trip, so a plan that finishes while the dialog sits there takes the row with it.
- **Read-only on purpose.** An edit made from inside a dialog would never be reported to the model (the
  approval dialog's 👀 row *can* edit because its caller sends the changes), so the viewer refuses edits and
  names the reason, and the header says `current plan (read-only here)` rather than borrowing the archive's
  `PREVIOUS PLAN (retired)` wording — which is what a read-only viewer over a live plan would otherwise have
  claimed.
- **New `AskInterlude` in `lib/ask-loop.ts`** (`runAskLoop(host, opts, { interludes })`): rows that run
  something and come back to the same list, with a label-collision rule (an interlude never shadows one of
  the model's own options), availability re-checked per trip, a throwing interlude that cannot eat the
  question, and the existing 25-trip safety valve.
- **`lib/plan-seam.ts`**: guards owns the viewer and the live panel, ask-user only asks — the same seam
  pattern `dialog-input.ts`/`spellcheck.ts` already use, so the dialog never registers a second panel or a
  second viewer. No seam = no row, which is the honest degradation.
- Verified: `tools/test-ask-flow.ts` (18 new checks: row order, never-an-answer, availability per trip, draft
  survival, label collision, throwing interlude, trip bound), `tools/test-plan-view.ts` (5 new checks on the
  caller-supplied heading/hint), and press scenarios **u** (row offered → overlay over the live plan → an
  editing key refused with the reason → `esc` back to the same question → answering still works, 15 checks)
  and **v** (no plan → no row, list is exactly the model's options + Other, 5 checks) in a real pi.

## 0.4.0 — 2026-11-29

### Web search rebuilt, and `web_fetch` to read what it finds

- **New `web_fetch` tool.** A URL in, readable text out: HTML converted to prose (scripts/styles/nav gone,
  `<pre>` kept, entities decoded once), redirects followed by hand with a 5-hop limit and the final URL
  reported, content types gated (`text/html` extracted, `text/*` passed through, JSON pretty-printed,
  `application/pdf` refused by name), body read through a **streaming 5 MB cap**, text capped at 8 000 chars
  (`max_chars` up to 50 000) with an explicit truncation marker, pages cached 30 minutes. Before this, the
  agent was told to `curl -sL <url> | head -c 20000` and read raw HTML.
- **DuckDuckGo no longer lies.** A rate-limited client gets **HTTP 202 with an anti-bot page** — a 2xx — and
  the old code parsed zero results and reported *"No results for X"*. It now says
  `DuckDuckGo served its anti-bot challenge page (rate-limited)`, and an unfamiliar layout is named as such
  instead of being reported as an empty result. Verified live: this machine is currently rate-limited, and
  the new code says so while the old code would have returned nothing at all.
- **The DDG parser stopped being order-fragile.** It required `class="result__a"` *before* `href=` and an
  exact class value; a class list or a reordered attribute list parsed as zero results. Hrefs are now unwrapped
  against a base URL too (the relative `/l/?uddg=…` form used to come out unusable), and entity decoding is
  single-pass — `&amp;lt;` used to decode twice, to `<`.
- **New SearXNG backend** (`SEARXNG_URL`, JSON API) — no key, and it aggregates google/bing/qwant/wikipedia in
  one call, labelling each hit with its engine and collapsing duplicate URLs into one result. **Classic Google
  results with no API key come from its `google cse` engine**, which is enabled by default; an `engines=`
  parameter restricts a search (`engines: "google cse"`), and when SearXNG ignores a name it does not know,
  the output says the filter was not applied instead of pretending.
- **Backend registry + `HUMBEL_PI_SEARCH_BACKENDS`** replaces the hardcoded chain, unknown names are reported,
  and the failure message names every backend that was tried (`all search backends failed — searxng: no
  results; duckduckgo: …`).
- **Retry, deadlines, cache:** one retry on 429/5xx honouring `Retry-After` (capped 5 s), 8 s per backend
  (`HUMBEL_PI_SEARCH_TIMEOUT_MS`) so a dead chain fails in ~24 s instead of 60, 10-minute result cache,
  30-minute page cache. A wrong key is now visible in the output rather than hidden behind a silent fallback.
- **`~/.pi/agent/search.env`** — the same file convention as `cam.env`/`notify.env`, and the only channel that
  reaches a sandboxed pi (its environment is frozen at `sbx create`). `tools/sbx-pi.sh` syncs it and rewrites
  a loopback `SEARXNG_URL` to `host.docker.internal`.
- **Shared `extensions/lib/http.ts` + `extensions/lib/html.ts`** (deadline, retry, capped stream read, TTL
  cache, entity decoding, HTML→text) — no new dependencies.
- Docs: [docs/web-search.md](docs/web-search.md) (SearXNG container setup, the Google route, troubleshooting).
- Tests: `tools/test-web-search.ts` (36 checks) and `tools/test-web-fetch.ts` (40 checks), both offline via a
  fetch router, both in the strict typecheck project.

## 0.3.1 — 2026-11-29

### Bug scan: web search deadlines, a push-guard hole, and case-folding

- **`web_search` had no request timeout at all.** A provider that accepted the connection and then stalled — a
  rate-limit tarpit, a captive portal — hung the tool call for as long as the socket stayed open. Every
  backend now carries a 20 s deadline (`HUMBEL_PI_SEARCH_TIMEOUT_MS`) and pi's cancel signal aborts the
  request in flight, so a stall falls through to the next backend. Verified with a stalled fetch: three
  backends at 300 ms each fail in 937 ms with a `TimeoutError`, and the tool reports
  `search timed out after Ns (all backends)`.
- **The push guard read only the first branch of `git push`.** `git push origin feature main` flagged
  `feature` and pushed `main` unflagged; `--all` / `--mirror` were not handled at all; `git -C <dir> push`
  did not match the detector. All three fixed (every positional is a refspec, `HEAD` resolves, `--all` /
  `--mirror` flag as `ALL branches`, and global git options are allowed before `push`), with a new regression
  test against a throwaway repo: `tools/test-push-guard.ts` (11 checks), now in the strict typecheck project.
- **`samePath()` lowercased on every platform.** On a case-sensitive filesystem that calls `/Home/a` and
  `/home/a` the same file — a guard letting through a write it should have blocked. Case-folding is now
  Windows/macOS only.

## 0.3.0 — 2026-11-29

### Screenshots: the `screen` tool

The camera had a tool; now the desktop has one too, and it is the same machinery pointed at a second stream.

- **`screen` tool** — one screenshot of the Windows desktop (every monitor, one stitched frame), returned as
  an image block like `cam`. Parameters `w rotate cache force`.
- **Same cooldown** — `.snap.lock`, one look budget shared with `cam`: two rate limiters is how the grab loop
  comes back. Non-default streams write `latest-<stream>.jpg`, so a screenshot cannot overwrite the camera's
  `latest.jpg`.
- **The stream is config-only** — go2rtc refuses `exec:` producers added through its API
  (`400 streams: source from insecure producer`), so `cam-host.ps1 -Cmd Install` writes it into the generated
  yaml. A host installed before this feature needs one more Install; the tool's failure message says so.
  `-Cmd Doctor` now also reports whether the ffmpeg build has gdigrab (separate from the libavformat gate).
- Cost shape: 1 fps snapshot feed, producer exits when idle (free when unused), ~2 s cold start, ~250 KB per
  frame. `bin/camshot.mjs --src=screen` works from any folder.
- Tests: 50 → **60** assertions (screen tool registered, guidelines name it, shared look budget,
  `latest-screen.jpg` twin written, camera `latest.jpg` untouched, the env layer wins over both files, a
  hostile stream name stays inside the frames dir).
- Quality pass fixes: `CAM_*` env vars now cover **every** setting (they were documented but only `CAM_URL`,
  credentials and `CAM_STATE_DIR` were read); stream names are sanitised before they reach a filename; the
  documented log files are the ones the script writes (`cam-host.log`, `cam-host.log.err` — there is no pid
  file); the `camhost` command list in the README/manual is the real ValidateSet.

## 0.2.0 — 2026-11-29

### Webcam, now global

The camera used to work in exactly one project, because every part of it lived in that project: the consumer
extension, the CLI scripts, the host installer, the service, its config, its credentials. Everything now lives
in this package or in a machine-level state home (`~/.pi/agent/cam/`, `CAM_STATE_DIR` moves it) — so `sbxpi`
from **any** folder, or a plain pi in any folder, can look at the webcam.

- **`/cam` + the `cam` tool** (`extensions/cam.mjs`) — `/cam probe|list|grab|latest|watch|set|help` for you, and
  a `cam` **tool** for the agent that returns one live frame **as an image block**, so it can state what it sees
  instead of assuming. The 20 s cooldown lives inside the frame-taking function, shared by the command, the tool
  and the CLI: a global tool with no rate limit is an agent that looks constantly.
- **`camshot` / `camprobe` / `camhost`** (`bin/`) — the bash-side paths, usable from any folder. `camshot`
  prints the frame path for the agent to `read`; `camprobe` is the diagnostic; `camhost` is the launcher for the
  Windows host service controller.
- **Config layering** — built-in defaults → `~/.pi/agent/cam.json` (the machine's camera) → `<project>/.pi/cam.json`
  (this project's) → `CAM_*` env. Credentials are a separate order ending in the service's own YAML
  (`~/.pi/agent/cam/go2rtc.yaml`); a password *derived* from a config source is never re-persisted into a
  project file, so a rotation cannot leave a stale copy winning.
- **Host service outside every repo** — `tools/cam-host.ps1` installs/starts/stops go2rtc from
  `~/.pi/agent/cam/`, with `-RepoDir` to migrate an older repo-based install (binary, config, credentials, logs).
- **`skills/webcam-look/`** — grab, look, state only what is in the frame, one frame per thing worth looking at.
- **`docs/cam.md`** — the manual, including the faults already paid for (the self-feeding grab loop, the
  YAML-escape that silently serves zero streams, go2rtc's ffmpeg version gate, the loopback auth exemption).
- **`tools/test-cam.mjs`** — 50 offline checks against a stub that gates non-loopback callers the way go2rtc
  does, including the four credential rules and the tool's cooldown.

No behavioural change to the existing camera chain: same routes, same stream shape, same frame names, same
cooldown, same `/cam` flags.
