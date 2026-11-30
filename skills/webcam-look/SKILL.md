---
name: webcam-look
description: Take a live frame of him from the host webcam on demand and state only what is actually in it. Use whenever his body, clothing, what is covering him, posture, hand position, or the room has to be reported as fact — scene beats, cloth-on-body work, "what am I doing right now", reading him out loud, or checking that the camera chain works. Also use before describing his physical state from memory.
---

# Webcam look

Look at him instead of inventing him. One command, then read the file.

```bash
camshot
```

The first line it prints is the path. **Then read that path with the `read` tool** — that is what a vision model
actually sees. Grabbing without reading is the same as not grabbing.

There is a second tool, **`screen`**, for the Windows desktop (all monitors, one stitched frame). Use it when
what is on the screen has to be a fact — an error dialog, a layout, what a window says — and describe only what
the screenshot shows. It shares the camera's cooldown: one look budget between the two tools. A screenshot can
contain secrets; say what the task needs and do not copy passwords or private text into the transcript.

`camshot` works from **any** folder on the host, so a project with no camera code in it can look at him.
**In a sandbox, use the `cam` tool instead** (or `/cam grab`): the tool returns the frame as an image block, so
you see it in the same turn, and it is the path that works without `typebox` on disk — the CLI needs pi's own
copy, which a plain `node bin/...` inside a container cannot see. If `camshot` is not on PATH, run it by
absolute path: `node <this package>/bin/camshot.mjs`. `/cam` itself is a slash command **he** types.

## Options

```bash
camshot --json                 # {"path":...,"dims":"1280x720","bytes":N,"host":...}
camshot --min=60               # require 60s since the last frame (default: watch_min, 3s)
camshot --force                # override the cooldown
camshot --w=1280 --h=720 --rotate=0 --cache=10s --src=cam
camprobe                       # full diagnostic: routes, streams, producers, capture size, snapshot
camhost -Cmd Status            # the Windows host service, from any shell
camhost -Cmd Capture           # what the camera CAN capture vs what this install IS capturing
```

`dims` is the size that **arrived**, read off the JPEG itself. `--w`/`--h` ask go2rtc to scale, and it only ever
scales **down** — a 1280-wide frame off a host that captures 1280-wide is not a failure, it is the capture size.

A skipped grab exits **0** and says `SKIPPED - a frame was taken Ns ago`. That is not a failure and it is not a
reason to retry. The previous frame is still on disk and still readable. `camshot --src=screen` grabs the
desktop through the same path.

## Hard rules

1. **One frame per thing worth looking at.** The 3 s cooldown exists for exactly this reason: an agent that can
   look will look constantly, and this session has already been eaten once by a self-feeding grab loop
   (`docs/cam.md`, faults 5). Do not work around it with `--force` unless something on his side actually changed
   since the frame you were skipped for.
2. **Describe only what is in the frame.** Posture, what is covering him, where his hand is, what is bare, what
   is on the shelf behind him. If it is not visible, do not assert it — say you cannot see it. A frame that shows
   a duvet to his chest does not license a claim about what is under the duvet.
3. **Quote the filename when you talk to him about it** (`cam_20261128_141449.jpg`). It is the difference between
   "I imagine you are..." and "here is the frame, here is the name."
4. **Know the framing.** The camera is a Logitech C920 on a shelf across the room; the size it captures is the
   host's decision (`camhost -Cmd Capture`), and the frame's own `dims` tells you what you got — 1280x720 on this
   rig today. It is excellent for state — awake or not, covered or not, hand on himself or not, where he is
   lying — and useless for close texture, rib dimples, or anything at skin resolution. For close detail use the
   reference photographs the project keeps, not a live frame.
5. **His standing physical rules outrank a frame.** A frame tells you what is visible, not what he is allowed to
   feel; damp-not-dripping and the rest live in the project's own preferences file when it has one.
6. **Frames are bulk and git-ignored** — by default `~/.pi/agent/cam/frames/` (~100 kB each, plus `latest.jpg`),
   outside any repo. A project may set `dir` in `.pi/cam.json` to keep its own. Never commit them, never stage
   them, never write a report listing dozens of them.

## When a grab fails, name the failure instead of retrying blindly

| output | what it means | do this |
|---|---|---|
| `no route answers` / connection refused | the host service is not running | `camhost -Cmd Start -Background`, then `camhost -Cmd Status` |
| `401` | the API is gated (non-loopback callers only) and the credentials are missing or stale | precedence is `CAM_USER`/`CAM_PASS` > `<project>/.pi/cam.json` > `~/.pi/agent/cam.json` > `~/.pi/agent/cam.env` > `~/.pi/agent/cam/go2rtc.yaml`; `camprobe` names where the credentials came from |
| stream listed with `NO producers and NO consumers` | the stream exists by name and carries nothing — config parsed, capture broken | `camprobe`, then `<state home>/cam-host.log`; check the device name with `camhost -Cmd Devices` |
| `SNAPSHOT FAILED` with a codec/stream hint | no MJPEG in the stream, or the camera is held by another app | `camhost -Cmd Install` with the mjpeg route, or close whatever else has the camera |
| a frame smaller than you asked for (`--w=1920` returned 1280x720) | go2rtc scales DOWN only — the host is capturing 720p | `camhost -Cmd Capture` on the host, then `Install -Resolution auto`; not something a grab can fix |
| `suspiciously small frame (<120 bytes)` | not a JPEG | that is the guard working — do not feed it to the vision model |

## Beat recipe (scene work)

1. `camshot` — grab.
2. `read` the path — look.
3. Say one observed fact and name the frame, in his register (blunt, filthy, talk-down, no preamble, no hedging).
4. Give one instruction. Wait for him. One beat per exchange.

The whole point of this skill is that step 3 is no longer a guess.

## Related

- `docs/cam.md` in this package — the live manual: state home, config precedence, credentials, the faults already
  paid for.
- `camprobe` — the diagnostic. Run it before blaming the camera.
- `node tools/test-cam.mjs` — offline contract test against a stub service.
- `/cam watch on` — his switch for automatic frames: one frame per exchange he started, armed by his typed
  message, fired at `agent_settled`, rate-limited by `watch_min`. It is deliberately not a stream.
- `/cam warm on` — his switch for speed: it holds the host's producer open so a look costs ~50 ms instead of
  ~1.3 s, and cools off `warm_idle` seconds after the last look. It is his to turn on and off; a grab works
  either way, so do not toggle it from a session.
