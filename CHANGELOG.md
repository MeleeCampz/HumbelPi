# Changelog

## 0.2.0 — 2026-11-29

### Webcam, now global

The camera used to work in exactly one project, because every part of it lived in that project: the consumer
extension, the CLI scripts, the host installer, the service, its config, its credentials. Everything now lives
in this package or in a machine-level state home (`~/.pi/agent/cam/`, `CAM_STATE_DIR` moves it) — so `sbxpi`
from **any** folder, or a plain pi in any folder, can look at the webcam.

- **`/cam` + the `cam` tool** (`extensions/cam.js`) — `/cam probe|list|grab|latest|watch|set|help` for you, and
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
- **`tools/test-cam.mjs`** — 49 offline checks against a stub that gates non-loopback callers the way go2rtc
  does, including the four credential rules and the tool's cooldown.

No behavioural change to the existing camera chain: same routes, same stream shape, same frame names, same
cooldown, same `/cam` flags.
