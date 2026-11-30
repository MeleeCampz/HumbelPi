/**
 * test-cam.mjs — contract test for the /cam consumer and the cam tool. No camera, no host service, no pi.
 *
 *   node tools/test-cam.mjs
 *
 * Stands up a stub that answers like go2rtc (/api, /api/streams, /api/frame.jpeg), points the extension at it
 * with CAM_URL, and proves: probe picks the route, list reads codecs from both wire shapes, grab writes a real
 * JPEG into the snapshot dir and a latest.jpg twin, grab passes width/rotate/cache through to the query, watch
 * mode takes one frame per exchange he started (and refuses to chain onto its own follow-up), a dead service
 * produces an error rather than a silent success, credentials resolve in the documented order, and a discovered
 * password is never laundered into a config file.
 *
 * Three hard lessons are already paid for in here:
 *
 * 1. Paths are compared SEPARATOR-AGNOSTICALLY. cam.mjs reports the path the host actually uses, which on
 *    Windows is backslashes. Raw string comparison meant the same code passed 12/12 in the sandbox and failed
 *    11/12 on Windows - a fault in the test, not in the tool.
 * 2. Nothing in here reads or writes the REAL ~/.pi/agent/cam.json or the real frames dir. CAM_STATE_DIR points
 *    the whole state home at a throwaway directory for the run, and the "project" is a throwaway too. The old
 *    teardown deleted the live .pi/cam.json it had been testing against: a diagnostic that eats the thing it
 *    measures. Never test against a live config.
 * 3. The stub GATES NON-LOOPBACK CALLERS once a username is set, because that is what go2rtc actually does
 *    (internal/api/api.go: isLoopback exempts 127.* and [::1]). An ungated stub proves nothing about auth.
 */

import { createServer } from "node:http";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import camExtension, { jpegDims, listStreams, loadConfig, warmStop } from "../extensions/cam.mjs";

// One throwaway world for the whole run: state home and project both under a temp dir.
const TMP = mkdtempSync(join(tmpdir(), "camtest-"));
const STATE = join(TMP, "state");
const repo = join(TMP, "project");
mkdirSync(join(repo, ".pi"), { recursive: true });
process.env.CAM_STATE_DIR = STATE;

// Compare paths separator-agnostically - see the header.
const norm = (s) => String(s).replace(/[\\/]+/g, "/");
// 1x1 JPEG plus padding, so the size guard has something honest to accept.
const JPEG = Buffer.concat([
  Buffer.from(
    "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAA//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AfwD/2Q==",
    "base64",
  ),
  Buffer.alloc(2048, 0x20),
]);

let fail = 0;
const ok = (cond, label, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${extra ? ` - ${extra}` : ""}`);
  if (!cond) fail++;
};

const seen = [];
const authSeen = [];
// A gated stub, because go2rtc gates every NON-loopback caller once api.username is set. The gate flag is
// toggled by the auth checks below.
let gate = false;
let gateUser = "";
let gatePass = "";
// The warm holder endpoint is counted, and so is how many holders are OPEN right now. "warm off closed it"
// has to be a fact about a socket, not a fact about a variable inside the extension.
let warmHits = 0;
let warmOpen = 0;
// The screen stream answers with different bytes than the camera, so "a screenshot must not overwrite the
// camera's latest.jpg" is provable rather than asserted about identical files.
const JPEG_SCREEN = Buffer.concat([JPEG, Buffer.alloc(512, 0x41)]);
const basic = (u, p) => "Basic " + Buffer.from(`${u}:${p}`, "utf8").toString("base64");
const stub = createServer((req, res) => {
  seen.push(req.url);
  authSeen.push(req.headers.authorization ?? "");
  if (gate && authSeen[authSeen.length - 1] !== basic(gateUser, gatePass)) {
    res.writeHead(401, { "content-type": "text/plain", "www-authenticate": 'Basic realm="go2rtc"' });
    return res.end("Unauthorized\n");
  }
  if (req.url.startsWith("/api/streams")) {
    res.writeHead(200, { "content-type": "application/json" });
    // Answer the way go2rtc v1.9.x actually does: name -> { producers: [{url}], consumers: [{url}] }.
    // The stub used to answer a flat [{type,codec}] list, which is not this service's shape - a stub that
    // does not match reality is how a broken stream list passes a test.
    return res.end(JSON.stringify({
      cam: {
        producers: [{ url: "ffmpeg:device?video=HD%20Pro%20Webcam%20C920&video_size=1280x720&framerate=30#video=mjpeg" }],
        consumers: [],
      },
      screen: {
        producers: [{ url: "exec:ffmpeg -f gdigrab -i desktop -vf scale=2560:-2 -f mjpeg - #video=mjpeg" }],
        consumers: [],
      },
      dead: { producers: [], consumers: [] },
    }));
  }
  if (req.url.startsWith("/api/frame.jpeg")) {
    res.writeHead(200, { "content-type": "image/jpeg" });
    return res.end(req.url.includes("src=screen") ? JPEG_SCREEN : JPEG);
  }
  if (req.url.startsWith("/api/stream.mjpeg")) {
    // What /cam warm holds open. It has to behave like the real thing - a stream that keeps feeding until the
    // consumer goes - because a 200 that ends at once would let a holder that leaks or gives up pass as warm.
    warmHits++;
    warmOpen++;
    res.writeHead(200, { "content-type": "multipart/x-mixed-replace; boundary=--frame" });
    const iv = setInterval(() => {
      try {
        res.write(Buffer.concat([Buffer.from("--frame\r\nContent-Type: image/jpeg\r\n\r\n", "utf8"), JPEG]));
      } catch {
        clearInterval(iv);
      }
    }, 80);
    const stop = () => {
      clearInterval(iv);
      warmOpen = Math.max(0, warmOpen - 1);
    };
    req.on("close", stop);
    res.on("close", stop);
    return;
  }
  if (req.url.startsWith("/api")) {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ version: "test-stub" }));
  }
  res.writeHead(404);
  res.end();
});

await new Promise((r) => stub.listen(0, "127.0.0.1", r));
const port = stub.address().port;
process.env.CAM_URL = `http://127.0.0.1:${port}`;

const commands = new Map();
const tools = new Map();
const handlers = new Map();
const entries = [];
const sent = [];
const notified = [];
const pi = {
  registerCommand: (name, opts) => commands.set(name, opts),
  registerTool: (t) => tools.set(t.name, t),
  registerEntryRenderer: () => {},
  appendEntry: (type, data) => entries.push({ type, data }),
  sendUserMessage: (text) => sent.push(text),
  on: (event, fn) => {
    (handlers.get(event) ?? handlers.set(event, []).get(event)).push(fn);
  },
};
const ctx = {
  cwd: repo,
  hasUI: true,
  isIdle: () => true,
  ui: { notify: (msg, level) => notified.push({ msg, level }) },
};

camExtension(pi);
const fire = async (event, ev, c = ctx) => {
  for (const fn of handlers.get(event) ?? []) await fn(ev, c);
};
const run = async (args, c = ctx) => {
  sent.length = 0;
  notified.length = 0;
  entries.length = 0;
  await commands.get("cam").handler(args, c);
  return { sent: [...sent], notified: [...notified], entries: [...entries], lines: reportLines(entries, notified) };
};

// Outside pi the TUI import fails and the extension reports through notify() instead of appendEntry.
// Either route is a correct delivery; the assertions accept whichever the loader produced.
function reportLines(entries, notified) {
  if (entries.length) return entries.flatMap((e) => e.data?.lines ?? []);
  return notified.flatMap((n) => n.msg.split("\n").slice(1));
}

const joined = (r) => r.lines.join(" | ");

let r = await run("help");
ok(r.lines.some((l) => l.includes("grab")), "help renders a report");
ok(r.lines.some((l) => l.includes("cam(src w h rotate cache force)")), "help names the cam tool", joined(r));
ok(r.lines.some((l) => l.includes("3s between looks")), "help prints the 3 s look budget", joined(r));
ok(r.lines.some((l) => l.includes("warm on|off|status")), "help names /cam warm", joined(r));

// --- frame size: read off the JPEG, not off a config ---------------------------------------------------------------------------------
// go2rtc scales a snapshot DOWN and never up, so "is this camera FullHD?" is only answerable from the frame.
// A synthetic SOF (past an APP0 segment, the shape real cameras put in front of it) proves the reader is
// reading the marker rather than getting lucky on the stub's own 1x1.
const mkSof = (w, h) => {
  const b = Buffer.alloc(64);
  b[0] = 0xff;
  b[1] = 0xd8; // SOI
  b[2] = 0xff;
  b[3] = 0xe0; // APP0
  b.writeUInt16BE(16, 4);
  b[20] = 0xff;
  b[21] = 0xc0; // SOF0 at 2+2+16
  b.writeUInt16BE(17, 22);
  b[24] = 8; // sample precision
  b.writeUInt16BE(h, 25);
  b.writeUInt16BE(w, 27);
  return b;
};
ok(jpegDims(mkSof(1920, 1080)) === "1920x1080", "jpegDims reads FullHD out of a SOF that sits behind an APP0", jpegDims(mkSof(1920, 1080)));
ok(jpegDims(mkSof(1280, 720)) === "1280x720", "and reads 720p too - the size this host is currently stuck on", jpegDims(mkSof(1280, 720)));
ok(jpegDims(JPEG) === "1x1", "jpegDims reads the stub's real 1x1 JPEG", jpegDims(JPEG));
ok(jpegDims(Buffer.from("not a jpeg at all")) === "", "a non-JPEG gets no invented size", JSON.stringify(jpegDims(Buffer.from("nope"))));

r = await run("probe");
ok(r.lines.some((l) => l.includes("up via")), "probe finds the route", joined(r));
ok(r.lines.some((l) => l.includes("mjpeg")), "probe lists stream codecs from the real go2rtc shape");
ok(r.lines.some((l) => l.includes("NO producers and NO consumers")), "a stream carrying nothing is reported as broken, not as fine", joined(r));

// Both wire shapes must read correctly: the v1.9.x producers/consumers object AND a flat codec list.
const flat = await (async () => {
  const srv = createServer((q, rs) => { rs.writeHead(200, { "content-type": "application/json" }); rs.end(JSON.stringify({ cam: [{ type: "video", codec: "mjpeg" }] })); });
  await new Promise((r2) => srv.listen(0, "127.0.0.1", r2));
  const host = `http://127.0.0.1:${srv.address().port}`;
  const out = await listStreams(host);
  srv.close();
  return out;
})();
ok(flat[0] && flat[0].codecs.includes("mjpeg"), "the flat codec-list shape is still read", JSON.stringify(flat));

// Frames default to the STATE HOME, not to a project directory - that is the whole point of the move: no
// frames in a git status. This project's cam.json is empty, so dir is unset.
r = await run("grab cam w=640 rotate=90 cache=10s");
const lastUrl = seen[seen.length - 1] ?? "";
const stateFrames = join(STATE, "cam", "frames");
ok(r.lines.some((l) => norm(l).includes(norm(stateFrames))), "grab writes into the machine-level frames dir", joined(r));
ok(lastUrl.includes("width=640") && lastUrl.includes("rotate=90") && lastUrl.includes("cache=10s"), "grab forwards query params", lastUrl);
ok(r.lines.some((l) => l.includes("1x1 ·")), "/cam grab reports the size that arrived, not the size asked for", joined(r));

const files = readdirSync(stateFrames);
const named = files.filter((f) => f.startsWith("cam_") && f.endsWith(".jpg"));
ok(files.includes("latest.jpg"), "grab wrote latest.jpg into the snapshot dir");
ok(named.length >= 1, "grab wrote a timestamped snapshot", named[0] ?? "");
ok(!readdirSync(repo).some((f) => f === "downloads"), "no frames directory was created in the project", readdirSync(repo).join(","));

r = await run("latest 3");
ok(r.lines.length >= 1, "latest lists snapshots", joined(r));
ok(r.lines.some((l) => l.includes("1x1")), "latest lists each snapshot's size", joined(r));

// A project may still name its own frames dir (PiChat keeps downloads/CAM). It has to win, or the default
// silently overrides a decision somebody made about where his photographs live.
const ownRepo = join(TMP, "ownrepo");
mkdirSync(join(ownRepo, ".pi"), { recursive: true });
const ownCtx = { ...ctx, cwd: ownRepo };
await run(`set dir=downloads/CAM`, ownCtx);
r = await run("grab cam", ownCtx);
ok(r.lines.some((l) => norm(l).includes(norm(join(ownRepo, "downloads/CAM")))), "a project dir= beats the machine default", joined(r));

// Watch mode: ONE frame per exchange he started. The 2026-11-28 fault was grabbing on message_end with
// role=assistant: one agent run emits an assistant message PER TOOL ROUND, so one reply queued several
// followUps, each followUp started a run that queued several more - a self-feeding chain that filled the
// context with images until he interrupted it. These assertions are that loop, dead.
// They run in their own throwaway repo: the live config is a running config, not a scratch pad, and a live pi
// session re-reads it on every event.
const watchRepo = join(TMP, "watchrepo");
mkdirSync(join(watchRepo, ".pi"), { recursive: true });
const watchCtx = { ...ctx, cwd: watchRepo };
await run("set watch_min=0", watchCtx);
await run("watch on", watchCtx);
sent.length = 0;
await fire("input", { source: "interactive", text: "continue where we left off" }, watchCtx);
await fire("agent_settled", {}, watchCtx);
ok(sent.filter((s) => s.includes("[cam watch]")).length === 1, "watch takes exactly one frame per exchange", JSON.stringify(sent));

sent.length = 0;
for (let i = 0; i < 6; i++) await fire("message_end", { message: { role: "assistant" } }, watchCtx);
await fire("agent_settled", {}, watchCtx);
ok(!sent.length, "assistant message_end no longer arms a grab - that was the loop driver", JSON.stringify(sent));

sent.length = 0;
await fire("input", { source: "extension", text: "[cam watch] fresh frame: downloads/CAM/x.jpg" }, watchCtx);
await fire("agent_settled", {}, watchCtx);
ok(!sent.length, "our own follow-up never re-arms watch", JSON.stringify(sent));

sent.length = 0;
notified.length = 0;
await run("set watch_min=600", watchCtx);
await fire("input", { source: "interactive", text: "and again" }, watchCtx);
await fire("agent_settled", {}, watchCtx);
ok(!sent.length && notified.some((n) => n.msg.includes("skipped")), "watch_min cooldown skips instead of stacking frames", JSON.stringify(notified.map((n) => n.msg)));

sent.length = 0;
await run("watch off", watchCtx);
await fire("input", { source: "interactive", text: "still there?" }, watchCtx);
await fire("agent_settled", {}, watchCtx);
ok(!sent.length, "watch off means no frames at all", JSON.stringify(sent));
rmSync(watchRepo, { recursive: true, force: true });
await run("set watch_min=3");

// Dead service: error, not silence.
process.env.CAM_URL = "http://127.0.0.1:1";
r = await run("grab cam");
ok(notified.some((n) => n.level === "error"), "dead service produces an error notification");

// --- credentials ----------------------------------------------------------------------------
// Run this half in a repo of its own. Credentials resolve CAM_USER/CAM_PASS > <project>/.pi/cam.json >
// ~/.pi/agent/cam.env > the machine-level go2rtc.yaml, and a real host config on this machine HAS credentials:
// without an isolated cwd AND an isolated CAM_STATE_DIR the test would quietly borrow them and assert nothing
// about its own.
const bareRepo = join(TMP, "authrepo");
mkdirSync(join(bareRepo, ".pi"), { recursive: true });
const bareCtx = { ...ctx, cwd: bareRepo };
gate = true;
gateUser = "tester";
gatePass = "letmein";
process.env.CAM_USER = gateUser;
process.env.CAM_PASS = gatePass;
process.env.CAM_URL = `http://127.0.0.1:${port}`;

r = await run("probe", bareCtx);
ok(r.lines.some((l) => l.includes("authenticated as 'tester'")), "probe reports the credentials it used", joined(r));
ok(authSeen[authSeen.length - 1] === basic(gateUser, gatePass), "the Basic header is the one the gate expects", authSeen[authSeen.length - 1] || "(none sent)");

r = await run(`grab cam w=640`, bareCtx);
ok(r.lines.some((l) => l.includes("saved")), "a gated service still serves /cam grab when the credentials match", joined(r));
ok(authSeen[authSeen.length - 1] === basic(gateUser, gatePass), "grab sends the header, not just probe", authSeen[authSeen.length - 1] || "(none sent)");

// Same service, no credentials: the answer must name 401 and point at the credential sources. Reporting this
// as "the service is down" sends you to restart something that is running fine.
process.env.CAM_USER = "";
process.env.CAM_PASS = "";
r = await run("probe", bareCtx);
ok(notified.some((n) => n.level === "error" && n.msg.includes("401") && n.msg.includes("ANSWERS but rejects")), "a 401 is reported as an auth fault, not as a dead service", notified.map((n) => n.msg.split("\n")[0]).join(" | "));

r = await run("grab cam", bareCtx);
ok(notified.some((n) => n.level === "error" && n.msg.includes("401") && n.msg.includes("ANSWERS but rejects")), "grab surfaces the 401 as an auth fault, not as a dead service or a codec fault", notified.map((n) => n.msg.split("\n")[0]).join(" | "));
ok(!notified.some((n) => n.msg.includes("MJPEG codec")), "the codec hint is not bolted onto an auth failure");

// A discovered password must not be laundered into cam.json by an unrelated `set`. The machine-level YAML is
// meant to be the single copy of the secret; once a duplicate lands in a project file it wins the precedence
// order, and a rotated host password then breaks later for a reason nobody can see.
mkdirSync(join(STATE, "cam"), { recursive: true });
writeFileSync(
  join(STATE, "cam", "go2rtc.yaml"),   // the path loadConfig actually reads: <state home>/go2rtc.yaml
  "api:\n  listen: \"0.0.0.0:1984\"\n  username: 'yamluser'\n  password: 'yamlpass'\n\nffmpeg:\n  exec: 'ffmpeg'\n",
);
process.env.CAM_USER = "";
process.env.CAM_PASS = "";
gateUser = "yamluser";
gatePass = "yamlpass";
r = await run("probe", bareCtx);
ok(r.lines.some((l) => l.includes("yamluser") && l.includes("go2rtc.yaml")), "credentials are read out of the machine-level YAML when nothing explicit is set", joined(r));
await run("set rotate=90", bareCtx);
const persisted = readFileSync(join(bareRepo, ".pi", "cam.json"), "utf8");
ok(!persisted.includes("yamlpass") && !persisted.includes('"user"'), "a YAML-discovered password is not laundered into cam.json by a set", persisted.replace(/\s+/g, " ").slice(0, 180));

// The extra credential source: ~/.pi/agent/cam.env, for a consumer that cannot see the YAML (a container's
// ~/.pi/agent is its own). It has to sit between the project file and the YAML, and it must not be reported
// as the YAML.
writeFileSync(join(STATE, "cam.env"), "# machine-level cam credentials (never in git)\nCAM_USER=envuser\nCAM_PASS='envpass'\n");
gateUser = "envuser";
gatePass = "envpass";
r = await run("probe", bareCtx);
ok(r.lines.some((l) => l.includes("envuser") && l.includes("cam.env")), "cam.env is a credential source, and it is named as itself", joined(r));
rmSync(join(STATE, "cam.env"), { force: true });

// --- new: config precedence ----------------------------------------------------------------
// Assert the WINNER, not the merge: three homes and the env override, in the documented order
// built-in < ~/.pi/agent/cam.json < <project>/.pi/cam.json < CAM_*.
const preRepo = join(TMP, "preRepo");
const preState = join(TMP, "preState");
mkdirSync(join(preRepo, ".pi"), { recursive: true });
mkdirSync(join(preState, "cam"), { recursive: true });
writeFileSync(join(preState, "cam.json"), JSON.stringify({ stream: "globalstream", w: 111, cache: "7s", hosts: ["http://global:1984"] }));
writeFileSync(join(preRepo, ".pi", "cam.json"), JSON.stringify({ stream: "projstream", w: 222 }));
process.env.CAM_STATE_DIR = preState;
const pre = loadConfig({ cwd: preRepo });
ok(pre.stream === "projstream" && pre.w === 222, "the project cam.json beats the machine cam.json", `stream=${pre.stream} w=${pre.w}`);
ok(pre.cache === "7s", "a key only the machine file carries still arrives", `cache=${pre.cache}`);
process.env.CAM_URL = "http://forced:1984";
const forced = loadConfig({ cwd: preRepo });
ok(forced.hosts.length === 1 && forced.hosts[0] === "http://forced:1984", "CAM_URL beats both files and leaves no fallback list", JSON.stringify(forced.hosts));
delete process.env.CAM_URL;
ok(loadConfig({ cwd: preRepo }).hosts[0] === "http://global:1984", "without CAM_URL the machine file's hosts are used", JSON.stringify(loadConfig({ cwd: preRepo }).hosts));
// The env layer covers every setting, not just the route and the credentials - it is the only layer a container
// can be handed without writing a file, which is why the docs list CAM_STREAM/CAM_W/... at all.
process.env.CAM_STREAM = "envstream";
process.env.CAM_W = "123";
const envCfg = loadConfig({ cwd: preRepo });
ok(envCfg.stream === "envstream" && envCfg.w === 123, "CAM_STREAM/CAM_W are a real config layer, above both files", `stream=${envCfg.stream} w=${envCfg.w}`);
delete process.env.CAM_STREAM;
delete process.env.CAM_W;
// A password in the MACHINE file must not be copied into a project file by a later `set` - the same rule as
// the YAML, reached by a different source.
writeFileSync(join(preState, "cam.json"), JSON.stringify({ user: "globaluser", pass: "globalpass" }));
process.env.CAM_URL = `http://127.0.0.1:${port}`;
gate = true; gateUser = "globaluser"; gatePass = "globalpass";
r = await run("probe", { ...ctx, cwd: preRepo });
ok(r.lines.some((l) => l.includes("globaluser")), "the machine cam.json is a credential source too", joined(r));
// Env must WIN over both files: it is the only source a container can be handed without writing a file, and
// a file that quietly beat it is how "I set CAM_PASS and it still 401s" happens.
process.env.CAM_USER = "envwins";
process.env.CAM_PASS = "envwins-pw";
// The gate has to expect the ENV pair. Otherwise the probe 401s and the assertion would pass on the error
// text alone - proving the message names the source, not that the env pair actually won.
gateUser = "envwins";
gatePass = "envwins-pw";
r = await run("probe", { ...ctx, cwd: preRepo });
ok(r.lines.some((l) => l.includes("up via")) && r.lines.some((l) => l.includes("envwins") && l.includes("CAM_USER/CAM_PASS")), "CAM_USER/CAM_PASS beats both cam.json files (200 with the env pair)", joined(r));
process.env.CAM_USER = "";
process.env.CAM_PASS = "";
await run("set rotate=45", { ...ctx, cwd: preRepo });
const prePersisted = readFileSync(join(preRepo, ".pi", "cam.json"), "utf8");
ok(!prePersisted.includes("globalpass"), "a machine-level password is not copied into the project file", prePersisted.replace(/\s+/g, " ").slice(0, 160));
process.env.CAM_STATE_DIR = STATE;

// --- new: the cam tool ---------------------------------------------------------------------
// The tool is the reason the move was worth doing, so it is tested as an interface, not as prose.
const toolRepo = join(TMP, "toolrepo");
mkdirSync(join(toolRepo, ".pi"), { recursive: true });
// Its own frames dir, so its cooldown clock is fresh: the machine-level frames dir already has a lock from
// the grabs above, and a test that tripped its own cooldown would be asserting a skip it did not intend.
writeFileSync(join(toolRepo, ".pi", "cam.json"), JSON.stringify({ dir: "downloads/CAM" }));
// The gate is still on: put it back to the credentials the isolated state home actually holds.
gateUser = "yamluser";
gatePass = "yamlpass";
const toolCtx = { ...ctx, cwd: toolRepo };
ok(tools.has("cam"), "the cam tool is registered", [...tools.keys()].join(","));
const tool = tools.get("cam");
ok(tool && tool.promptGuidelines && tool.promptGuidelines.every((g) => /\bcam\b/.test(g)), "every promptGuidelines bullet names cam (they are appended flat to <rules>)", JSON.stringify(tool?.promptGuidelines ?? []));

const first = await tool.execute("call-1", { w: 640 }, undefined, undefined, toolCtx);
const img = (first.content ?? []).find((c) => c.type === "image");
ok(!!img && img.mimeType === "image/jpeg", "the tool returns an image block", JSON.stringify((first.content ?? []).map((c) => c.type)));
ok(first.details && first.details.ok === true && first.details.skipped === false, "the tool reports a real grab in details", JSON.stringify(first.details));
const written = first.details.path;
const onDisk = readFileSync(written);
const decoded = Buffer.from(img.data, "base64");
ok(norm(written) === norm(join(toolRepo, "downloads/CAM", written.split(/[\\/]/).pop())) || existsInStateHome(written), "details.path is where the frame actually landed", written);
// The stub's JPEG is a real 160-byte 1x1 JPEG plus 2048 bytes of padding so the size guard has something
// honest to accept. So: the image block must be byte-for-byte the file, must open with the SOI marker and
// must contain the EOI marker where the JPEG itself ends - not a placeholder that happens to have the shape.
ok(decoded.equals(onDisk) && decoded.subarray(0, 3).toString("hex") === "ffd8ff" && decoded.includes(Buffer.from("ffd9", "hex")), "the image block is real JPEG bytes, not a stub of the right shape", `${decoded.length} bytes == the ${onDisk.length}-byte file, SOI FFD8FF, EOI FFD9 present`);
ok(first.details.bytes === onDisk.length, "details.bytes matches the file on disk", `${first.details.bytes} vs ${onDisk.length}`);
ok(first.content.some((c) => c.type === "text" && c.text.includes(written)), "the text half names the path too", first.content[0]?.text ?? "");
ok(first.details.dims === "1x1" && first.content[0].text.includes("(1x1,"), "the tool names the frame size in the text AND in details", `${first.details.dims} | ${first.content[0].text}`);

// The cooldown is inside the tool, not left to judgement - this is the guard a GLOBAL tool needs most.
const second = await tool.execute("call-2", {}, undefined, undefined, toolCtx);
ok(second.content[0].text.startsWith("SKIPPED"), "two back-to-back tool calls produce one frame and one SKIPPED", second.content[0].text);
ok(second.details && second.details.ok === true && second.details.skipped === true, "the skip is not an error", JSON.stringify(second.details));
ok(!(second.content ?? []).some((c) => c.type === "image"), "the skip puts no image into the context", JSON.stringify((second.content ?? []).map((c) => c.type)));
ok(Object.keys(second.details).sort().join(",") === Object.keys(first.details).sort().join(","), "details has the same shape in every return", Object.keys(second.details).sort().join(","));

const third = await tool.execute("call-3", { force: true }, undefined, undefined, toolCtx);
ok(third.details.ok === true && third.details.skipped === false, "force= is honoured, and only force", JSON.stringify(third.details));

// A dead service through the tool: a named failure, not an empty result the model can fill in with a guess.
process.env.CAM_URL = "http://127.0.0.1:1";
const dead = await tool.execute("call-4", { force: true }, undefined, undefined, toolCtx);
ok(dead.details.ok === false && dead.content[0].text.includes("/cam probe"), "no frame comes back as a named failure, not a silent one", dead.content[0].text);
process.env.CAM_URL = `http://127.0.0.1:${port}`;

// --- the screen tool -----------------------------------------------------------------------
// Same machinery, different stream. What has to be true: it is registered, its guidelines name it (they are
// appended flat to <rules>), it shares the ONE look budget with cam, and each monitor writes its own
// latest-screen-<n>.jpg twin instead of clobbering the camera's latest.jpg.
ok(tools.has("screen"), "the screen tool is registered", [...tools.keys()].join(","));
const screenTool = tools.get("screen");
ok(screenTool && screenTool.promptGuidelines && screenTool.promptGuidelines.every((g) => /\bscreen\b/.test(g)), "every promptGuidelines bullet names screen", JSON.stringify(screenTool?.promptGuidelines ?? []));

const scrSkip = await screenTool.execute("scr-1", {}, undefined, undefined, toolCtx);
ok(scrSkip.content[0].text.startsWith("SKIPPED"), "cam and screen share one look budget (the cam grab a moment ago blocks the screenshot)", scrSkip.content[0].text);

const scr = await screenTool.execute("scr-2", { force: true }, undefined, undefined, toolCtx);
const scrImg = (scr.content ?? []).find((c) => c.type === "image");
ok(!!scrImg && scrImg.mimeType === "image/jpeg", "the screen tool returns an image block", JSON.stringify((scr.content ?? []).map((c) => c.type)));
ok(scr.details.monitors >= 1, "details reports how many monitors came back", JSON.stringify(scr.details));
ok(scr.content[0].text.includes("[1x1]"), "the screen text names the size of what it returned", scr.content[0].text);
const toolFrames = readdirSync(join(toolRepo, "downloads", "CAM"));
ok(toolFrames.some((f) => /^screen-\d+_\d{8}_\d{6}\.jpg$/.test(f)), "each monitor snapshot is named screen-<n>_<ts>.jpg", toolFrames.join(","));
ok(toolFrames.some((f) => f.startsWith("latest-screen-")), "each monitor gets its own latest-screen-<n>.jpg twin", toolFrames.join(","));
const latestLen = readFileSync(join(toolRepo, "downloads", "CAM", "latest.jpg")).length;
ok(latestLen === onDisk.length, "the screenshot did not overwrite the camera's latest.jpg", `${latestLen} vs ${onDisk.length}`);
const screenLen = readFileSync(join(toolRepo, "downloads", "CAM", "latest-screen-1.jpg")).length;
ok(screenLen > onDisk.length, "the screen bytes are the screen stream's bytes, not the camera's", `${screenLen} vs ${onDisk.length}`);

// A stream name is config, not a program: it reaches the filesystem, so it must not be able to climb out of the
// frames dir. "a/../../b" becomes one harmless filename (dots stay, separators do not).
const weird = await tool.execute("call-5", { src: "a/../../b", force: true }, undefined, undefined, toolCtx);
ok(
  existsSync(weird.details.path) && norm(weird.details.path).startsWith(norm(join(toolRepo, "downloads", "CAM")) + "/"),
  "a hostile stream name still lands inside the frames dir",
  weird.details.path,
);

// --- /cam warm: a throwaway consumer, so the next grab is not a cold start --------------------------------
// Measured on the live host (2026-11-30): 1.10-1.52s cold, 0.046-0.078s with any consumer already open, and
// cache=10s does not rescue a dead producer (1.07s). What is under test here is the LIFECYCLE, not the
// request: on opens exactly one holder, it is really open (the stub counts open sockets), a look re-arms it,
// off closes it and does not reconnect, and a window that lapses closes it by itself. A holder that leaks is
// a camera still running after he said stop - the one failure this feature is not allowed to have.
const sleep = (ms) => new Promise((res2) => setTimeout(res2, ms));

r = await run("warm on");
ok(joined(r).includes("warm ON"), "/cam warm on reports ON", joined(r));
await sleep(1500);
ok(warmOpen === 1, "warm holds exactly one consumer", `open=${warmOpen}`);
ok(seen.some((u) => u.startsWith("/api/stream.mjpeg?src=cam")), "the holder is a real GET on the stream endpoint", seen.filter((u) => u.startsWith("/api/stream")).join(",") || "none");

r = await run("warm status");
ok(joined(r).includes("holding now"), "status says holding", joined(r));
ok(/kB in \d+ chunk/.test(joined(r)), "status proves it is consuming bytes, not just parking a socket", joined(r));

await run("warm off");
await sleep(700); // the stub counts a holder as open until its socket really closes - that is the honest clock
ok(warmOpen === 0, "/cam warm off closes the holder", `open=${warmOpen}`);
const hitsAfterOff = warmHits;
await sleep(1500);
ok(warmOpen === 0 && warmHits === hitsAfterOff, "a closed holder does not reconnect", `${hitsAfterOff} -> ${warmHits} hits, open=${warmOpen}`);

// A look re-arms it. warmStop() is the same call the lapse path makes, so the holder is genuinely closed
// here and only takeFrame can open it again.
await run("set warm=1");
await sleep(1200);
const hitsBeforeLook = warmHits;
warmStop();
await sleep(700);
ok(warmOpen === 0, "the holder is closed again before the look", `open=${warmOpen}`);
r = await run("grab cam");
await sleep(1500);
ok(warmHits > hitsBeforeLook && warmOpen === 1, "a look re-arms a holder that had closed (cfg warm, no /cam warm typed)", `${hitsBeforeLook} -> ${warmHits} hits, open=${warmOpen}`);

// `set warm=off` is a live switch, not just a value in a file.
await run("set warm=off");
await sleep(700);
ok(warmOpen === 0, "set warm=off closes a holder that was already running", `open=${warmOpen}`);

// The window lapses by itself: warm_idle=1 against a 5s tick is gone in ~6s with nobody typing.
await run("set warm_idle=1");
notified.length = 0;
await run("warm on");
await sleep(1500);
ok(warmOpen === 1, "warm_idle=1 still opens a holder", `open=${warmOpen}`);
await sleep(6500);
ok(warmOpen === 0, "the window lapses on its own - warm is not a permanent camera", `open=${warmOpen}`);
ok(notified.some((n) => /cold again/.test(n.msg)), "and it says so out loud", JSON.stringify(notified.map((n) => n.msg)));

await run("warm off");
ok(loadConfig(ctx).warm === false, "warm is off again in the persisted config", JSON.stringify(loadConfig(ctx).warm));
ok(warmOpen === 0, "nothing is left holding the camera at the end of the suite", `open=${warmOpen}`);

// The budget itself: 3 s, not 20 s. A second look inside one exchange has to be possible when the first frame
// was not enough; a grab on every tool round still is not.
await new Promise((r) => setTimeout(r, 3200));
const later = await tool.execute("call-6", {}, undefined, undefined, toolCtx);
ok(later.details.ok === true && later.details.skipped === false, "a second look is allowed once 3 s have passed", JSON.stringify(later.details));

function existsInStateHome(p) {
  return norm(p).includes(norm(join(STATE, "cam", "frames")));
}

rmSync(bareRepo, { recursive: true, force: true });
rmSync(TMP, { recursive: true, force: true });
stub.close();
console.log(fail ? `\n${fail} FAIL` : "\nall cam checks passed");
process.exit(fail ? 1 : 0);
