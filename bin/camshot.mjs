#!/usr/bin/env node
/**
 * camshot — take ONE frame of him, on demand, from any folder. No pi, no slash command.
 *
 *   camshot                 -> prints the path, nothing else
 *   camshot --json          -> {"path":...,"bytes":N,"host":...}
 *   camshot --w=1280 --cache=10s --rotate=0 --src=cam
 *   camshot --force         -> ignore the cooldown
 *   camshot --min=60        -> require 60s since the last frame
 *   camprobe                -> the full diagnostic (routes, streams, snapshot, frame size)
 *
 * The frame size is reported (--json carries `dims`): what arrived, read off the JPEG, because go2rtc only
 * ever scales a snapshot DOWN and a 1280-wide result means the host captures 1280-wide.
 *
 * `/cam warm` does not apply here, and deliberately so: this process exits the moment it has printed a path,
 * so a keep-alive holder opened here would die with it and warm nothing. takeFrame is called with
 * noWarm=true; the warm window is a pi-session thing.
 *
 * Why this exists as a script and not just `/cam grab`: `/cam` is a slash command, and a slash command is
 * something HE types, not something the agent can call. This is the on-demand path - bash is.
 *
 * The PROJECT is the current directory (process.cwd()), not the folder this script lives in. That is the
 * point of the package: a directory with no camera code in it can look at him. Settings resolve
 * ~/.pi/agent/cam.json -> <cwd>/.pi/cam.json -> CAM_* env, exactly as /cam resolves them.
 *
 * The cooldown is enforced in extensions/cam.mjs (takeFrame) rather than left to judgement, because the
 * failure mode of an agent that can look is an agent that looks constantly: a grab loop already ate one
 * session (docs/cam.md). One frame per thing worth looking at. A skip exits 0 and says so; it is not an
 * error, and --force is not the answer to a skip.
 *
 * This imports the extension module directly, so it needs `typebox` resolvable - which it is from a host clone
 * of this repo (tools/mklink.bat gives the dev-time resolution). Inside a container, use the `cam` tool or
 * /cam grab: pi maps its own packages for an extension it loaded, and does not for a bare `node bin/...`.
 * The failure below names that instead of dumping a resolver stack trace.
 */

let loadConfig, takeFrame;
try {
  ({ loadConfig, takeFrame } = await import("../extensions/cam.mjs"));
} catch (e) {
  if (String(e?.code ?? "").includes("MODULE_NOT_FOUND") && /typebox/.test(String(e?.message))) {
    console.error(
      "camshot: extensions/cam.mjs needs `typebox` resolvable from this copy of the package, and it is not.\n" +
        "  On a host clone: run tools/mklink.bat once (it links pi's own packages into node_modules).\n" +
        "  Inside a pi sandbox: use the `cam` tool or /cam grab - pi supplies typebox to extensions it loads,\n" +
        "  but not to a bare `node bin/...`.",
    );
    process.exit(2);
  }
  throw e;
}

const project = process.cwd();
const cfg = { ...loadConfig({ cwd: project }) };
const ctx = { cwd: project, ui: { notify: (m) => console.error(`[notify] ${m}`) } };

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const a = args.find((x) => x.startsWith(`--${name}=`));
  return a === undefined ? dflt : a.split("=").slice(1).join("=");
};
const flag = (name) => args.includes(`--${name}`);
const asJson = flag("json");

const out = (obj) => {
  if (asJson) return console.log(JSON.stringify(obj));
  // The path is the line that matters - bare, first, so it can be pasted straight into the read tool.
  if (obj.path !== undefined) console.log(obj.path);
  if (obj.bytes !== undefined) console.log(`bytes ${obj.bytes}`);
  if (obj.host !== undefined) console.log(`host ${obj.host}`);
  if (obj.note !== undefined) console.log(obj.note);
};

const got = await takeFrame(
  ctx,
  cfg,
  {
    src: opt("src", cfg.stream),
    w: Number(opt("w", cfg.w)) || 0,
    h: Number(opt("h", cfg.h)) || 0,
    rotate: Number(opt("rotate", cfg.rotate)) || 0,
    cache: opt("cache", cfg.cache),
    force: flag("force"),
  },
  // noWarm: a one-shot CLI cannot hold a producer open - it is gone a millisecond after this line.
  { min: Number(opt("min", cfg.watch_min ?? 3)), noWarm: true },
);

if (got && got.skipped) {
  out({
    path: got.path,
    note: `SKIPPED - a frame was taken ${got.since}s ago and this tool requires ${got.minSec}s between looks (the existing frame is still on disk; --force overrides)`,
  });
  process.exit(0);
}

if (!got) {
  const reason =
    "SNAPSHOT FAILED - no frame came back. Causes, in order: no route answers (host service not running: " +
    "camhost -Cmd Start -Background), 401 (credentials: CAM_USER/CAM_PASS > <project>/.pi/cam.json > " +
    "~/.pi/agent/cam.json > ~/.pi/agent/cam.env > ~/.pi/agent/cam/go2rtc.yaml), stream exists but has no " +
    "producer (run camprobe), wrong device name or camera held by another app (camhost -Cmd Devices).";
  if (asJson) console.log(JSON.stringify({ error: reason }));
  else console.log(reason);
  process.exit(1);
}

out({ path: got.path, dims: got.dims, bytes: got.bytes, host: got.host ?? cfg.hosts[0], note: `cooldown set: ${Math.round(Math.max(0, Number(cfg.watch_min ?? 3)) || 0)}s` });
