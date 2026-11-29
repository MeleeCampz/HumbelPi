# Changelog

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
