/**
 * cam.js — look at the world through his webcam, from ANY project, host or sandbox.
 *
 *   /cam probe                 which host route answers (host.docker.internal first, then loopback)
 *   /cam list                  streams go2rtc is serving, with their codecs
 *   /cam grab [stream] [opts]  pull ONE JPEG snapshot and tell me the path
 *   /cam latest [n]            the n most recent snapshots already on disk (newest first)
 *   /cam watch on|off|status   one frame per exchange he started (never a frame per assistant message)
 *   /cam warm on|off|status    keep the capture producer hot between looks (~1.3s cold -> ~50ms warm)
 *   /cam set <k>=<v>           stream=… dir=… w=… h=… rotate=… cache=… hosts=a,b user=… pass=…
 *                              watch_min=… warm=on|off warm_idle=…
 *   /cam help
 *
 * grab options: <stream> [w=1280] [h=720] [rotate=90] [cache=10s]
 *
 * Every frame reports its own size (the JPEG SOF marker, not a config guess): /cam latest, /cam grab, the cam
 * tool's text and details, the screen tool, and camprobe. go2rtc scales a snapshot DOWN and never up, so the
 * only way to get a 1920x1080 frame is a host that CAPTURES 1920x1080 - `camhost -Cmd Install -Resolution
 * auto` picks the largest mode the camera really offers, up to FullHD, and refuses one it does not have.
 *
 * Plus the `cam` TOOL (§ below the command): one live frame returned as an image block, so "I looked at
 * him" and "I imagined him" are different observables. Before the tool existed the agent had to grab and
 * then remember to `read` the path, and what it skipped is exactly the claim that needed the frame.
 *
 * The service is go2rtc on the Windows host (tools/cam-host.ps1 in this package). This extension is only a
 * consumer: it never touches the camera, it asks the service for a frame and writes it where the read tool
 * can see it. Snapshots land OUTSIDE every repo by default (~/.pi/agent/cam/frames) - they are bulk, some
 * of them will be of him, and none of them belong in a `git status`.
 *
 * Config homes, later wins:
 *
 *   built-in DEFAULTS  <  ~/.pi/agent/cam.json  <  <project>/.pi/cam.json  <  CAM_* env vars
 *
 * so one machine-level setting applies everywhere and a project can still say otherwise. CAM_STATE_DIR
 * relocates the whole state home (the offline test uses it; a second machine would too). CAM_URL is an
 * override, not a preference.
 *
 * Credentials: if the host config has api.username/api.password, every NON-loopback request needs Basic
 * auth, and a sandbox request is always non-loopback (it arrives over the docker/Hyper-V bridge). The
 * machine-level go2rtc.yaml - the file the host helper writes - is read last so there is one copy of the
 * secret instead of two; CAM_USER/CAM_PASS, <project>/.pi/cam.json, ~/.pi/agent/cam.json and
 * ~/.pi/agent/cam.env come first for a consumer that cannot see that file (a container cannot).
 *
 * Why a native host service and not a container: a Windows webcam is a dshow device and Docker's WSL2
 * backend does not hand it to a container. go2rtc.exe on 0.0.0.0:1984 answers on loopback, on the
 * WSL/Hyper-V adapter, and for a sandbox request to host.docker.internal:1984 - the same route the TTS
 * host helper already proved on 8190.
 *
 * Plain JS, no deps: fetch is Node 18+. Requests bypass the sandbox proxy on purpose - the proxy
 * cannot reach the host's own listener, exactly like the 502 you get from host.docker.internal when it
 * is routed through it.
 */

import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { get as httpGetRaw } from "node:http";
import { isAbsolute, join } from "node:path";
import { Type } from "typebox";

let tui = null;
try {
  tui = await import("@earendil-works/pi-tui");
} catch {
  tui = null;
}

// node:http talks to the host listener directly - the sandbox proxy is never consulted, which is the
// whole point (the proxy cannot reach a host-side listener). fetch() would obey HTTP_PROXY here.
for (const k of ["NO_PROXY", "no_proxy"]) {
  if (process.env[k] && !process.env[k].includes("host.docker.internal")) {
    process.env[k] = `${process.env[k]},host.docker.internal`;
  }
}

const DEFAULTS = {
  hosts: ["http://host.docker.internal:1984", "http://127.0.0.1:1984", "http://localhost:1984"],
  stream: "cam",
  // screen_stream removed: the screen tool now uses per-monitor streams (screen-1..screen-4)
  dir: "", // empty = the machine-level frames dir. A project may name one of its own (see dirOf).
  w: 0,
  h: 0,
  rotate: 0,
  cache: "",
  watch: false,
  // The look budget for every agent-facing path (the cam tool, the screen tool, watch mode, camshot). 3 s is
  // short enough that a second look inside one exchange is possible when the first answer was not enough,
  // and still long enough to stop the loop a cooldown exists for: an agent that grabs on every round.
  // The screen producer is a ~1 fps snapshot feed, so 3 s also lands just outside one frame interval.
  watch_min: 3,
  // warm: keep the capture producer RUNNING between looks instead of paying a cold start for every one.
  // Measured on this host's live service (2026-11-30): a cold grab is 1.10-1.52 s, the same grab with any
  // consumer already open is 0.046-0.078 s, and cache=10s does not rescue a dead producer (1.07 s). A warm
  // holder is that throwaway consumer - see the warm block below the frame machinery.
  warm: false,
  // How long the holder stays armed after the last arming (a look, or /cam warm on). Session-scoped on
  // purpose: pi being alive is not a reason to film the room forever, so the window lapses and the LED goes
  // off. 0 means "warm requested but never held" and is treated as off.
  warm_idle: 120,
  user: "",
  pass: "",
};

// The state home, outside every repo. CAM_STATE_DIR is the documented override for the whole thing.
// It must NEVER default to a repo path: that is how frames and the host's API password end up in a public
// repo's git status, where the pre-push secret scan is the only thing standing between them and GitHub.
const stateParent = () => process.env.CAM_STATE_DIR || join(process.env.HOME || process.env.USERPROFILE || "", ".pi", "agent");
const stateHome = () => join(stateParent(), "cam");            // go2rtc.yaml + frames live here
const globalConfigFile = () => join(stateParent(), "cam.json");  // machine-level settings
const globalEnvFile = () => join(stateParent(), "cam.env");      // machine-level CAM_USER/CAM_PASS, never in git
const framesDefault = () => join(stateHome(), "frames");

// Watch-mode state lives at module scope so the /cam handler and the event handlers can both reach it
// without ordering tricks.
const watch = { armed: false, selfStarted: false, ctx: null };

function repoOf(ctx) {
  return ctx.cwd;
}

function configFile(ctx) {
  return join(repoOf(ctx), ".pi", "cam.json");
}

function readJson(p) {
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readText(p));
  } catch {
    /* a broken cam.json falls back rather than breaking the command - same rule for both homes */
    return null;
  }
}

// Credentials for a gated API. go2rtc's Basic-auth middleware only runs when the remote address is NOT
// loopback (internal/api/api.go: isLoopback matches 127.* and [::1], and the unix socket "@"), so the host's
// own Status/Probe on 127.0.0.1 sail through with no header while a sandbox request - which always arrives
// over the bridge as a foreign address - is gated. "It works from Windows" therefore proves nothing about
// this path, and the failure mode this prevents is exactly that: a chain verified on the host, 401 in pi.
//
// Order (same as before the move, with the new sources placed around it):
//   CAM_USER + CAM_PASS  >  <project>/.pi/cam.json user+pass  >  ~/.pi/agent/cam.json user+pass  >
//   ~/.pi/agent/cam.env  >  api.username / api.password in the machine-level go2rtc.yaml.
// Reading the YAML last is still deliberate - the secret then lives in one file, the one the host helper
// writes, and re-running Install cannot leave /cam holding a stale copy. cam.env is the flat-file source for
// a consumer that cannot see the YAML at all: a container's ~/.pi/agent is its own, not the host's, and
// tools/sbx-pi.sh writes CAM_USER/CAM_PASS into it exactly like it writes notify.env.
function yamlCreds() {
  const p = join(stateHome(), "go2rtc.yaml");
  if (!existsSync(p)) return null;
  let txt;
  try {
    txt = readText(p);
  } catch {
    return null;
  }
  // Only the api: block - a username: under some other module is not the API gate.
  const block = txt.match(/^api:\r?\n([\s\S]*?)(?=^\S)/m);
  if (!block) return null;
  const pick = (key) => {
    const m = block[1].match(new RegExp(`^\\s+${key}:\\s*(?:'([^']*)'|"([^"]*)"|(\\S+))`, "m"));
    if (!m) return "";
    return String(m[1] ?? m[2] ?? m[3] ?? "").trim();
  };
  const user = pick("username");
  if (!user) return null;
  return { user, pass: pick("password") };
}

// ~/.pi/agent/cam.env: flat KEY=value lines, "#" comments, optional `export `, single or double quotes
// stripped. Same shape as notify.env, same reason - a file survives `sbx create` freezing a container's
// environment, and it is a place a secret can live that is not in any repo.
function camEnvCreds() {
  const p = globalEnvFile();
  if (!existsSync(p)) return null;
  let txt;
  try {
    txt = readText(p);
  } catch {
    return null;
  }
  const vals = {};
  for (const raw of txt.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?(CAM_USER|CAM_PASS)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    vals[m[1]] = v;
  }
  if (!vals.CAM_USER) return null;
  return { user: vals.CAM_USER, pass: vals.CAM_PASS ?? "" };
}

// credsFrom is the file that carried user+pass into cfg. Only the PROJECT cam.json counts as his own
// setting; anything else is derived, and derived credentials are never written back into a project file
// (see saveConfig). That is what keeps one secret from becoming two.
const configFileLike = "cam.json"; // a marker for "the project's own cam.json said so", not a real path

function loadCreds(cfg, src = {}) {
  // Env FIRST: it is the only source a container can be handed without writing a file, and an override is
  // an override - the same rule CAM_URL follows. A file that quietly beat it is how "I set CAM_PASS and it
  // still 401s" happens.
  if (process.env.CAM_USER && process.env.CAM_PASS) return { user: process.env.CAM_USER, pass: process.env.CAM_PASS, source: "CAM_USER/CAM_PASS" };
  // Then the config files, most specific first. Only the project's own file counts as his setting; a
  // password that arrived from anywhere else is derived and is never written back (see saveConfig).
  if (src.project) return { user: cfg.user, pass: cfg.pass, source: configFileLike, derived: false };
  if (src.machine) return { user: cfg.user, pass: cfg.pass, source: globalConfigFile(), derived: true };
  const e = camEnvCreds();
  if (e) return { user: e.user, pass: e.pass, source: globalEnvFile(), derived: true };
  const y = yamlCreds();
  if (y) return { user: y.user, pass: y.pass, source: join(stateHome(), "go2rtc.yaml"), derived: true };
  return null;
}

function loadConfig(ctx) {
  const cfg = { ...DEFAULTS };
  const g = readJson(globalConfigFile());
  if (g) Object.assign(cfg, g);
  const proj = readJson(configFile(ctx));
  // Later wins: the project's file beats the machine's file, so a project can say "this folder puts its
  // frames in downloads/CAM" without editing anything global.
  if (proj) Object.assign(cfg, proj);
  // Where the credentials in cfg came from. A global cam.json that holds a password does NOT make that
  // password "his project setting" - saveConfig would then copy it into a tracked project file.
  // The env layer, last of all: the same key names the config files use, upper-cased. This is the only layer a
  // container can be handed without writing a file, so it has to exist for every setting - not just the
  // credentials (see tools/sbx-pi.sh). CAM_URL stays special-cased: it is an override that replaces the host
  // list outright, not "a host".
  const ENV_KEYS = {
    CAM_STREAM: "stream",
    // CAM_SCREEN_STREAM removed: screen tool uses screen-1..screen-4 streams
    CAM_DIR: "dir",
    CAM_W: "w",
    CAM_H: "h",
    CAM_ROTATE: "rotate",
    CAM_CACHE: "cache",
    CAM_WATCH_MIN: "watch_min",
    CAM_WATCH: "watch",
    CAM_WARM: "warm",
    CAM_WARM_IDLE: "warm_idle",
  };
  for (const [env, key] of Object.entries(ENV_KEYS)) {
    const v = process.env[env];
    if (v === undefined || v === "") continue;
    if (["w", "h", "rotate", "watch_min", "warm_idle"].includes(key)) cfg[key] = Number(v) || 0;
    else if (key === "watch") cfg.watch = v === "1" || v.toLowerCase() === "true";
    else if (key === "warm") cfg.warm = truthy(v);
    else cfg[key] = v;
  }
  if (process.env.CAM_URL) cfg.hosts = [process.env.CAM_URL]; // override, not preference - a forced route must not fall back to a stale list
  const creds = loadCreds(cfg, { project: !!(proj && proj.user && proj.pass), machine: !!(g && g.user && g.pass) });
  if (creds) {
    // Mark provenance. Without this flag a discovered password is indistinguishable from one he typed,
    // and saveConfig persists it into cam.json as if it were his setting - see saveConfig.
    cfg.derivedCreds = creds.derived !== false;
    cfg.user = creds.user;
    cfg.pass = creds.pass;
    cfg.credsSource = creds.source;
    cfg.auth = "Basic " + Buffer.from(`${creds.user}:${creds.pass}`, "utf8").toString("base64");
  }
  return cfg;
}

function saveConfig(ctx, cfg) {
  // Strip the derived credential fields. A password copied into cam.json from the host YAML is a second
  // secret that outlives the first and then wins the precedence order, which is how a rotated password keeps
  // working for a while and breaks mysteriously later. Explicit "set user= pass=" still persists.
  const { auth, credsSource, derivedCreds, ...persist } = cfg;
  if (derivedCreds) {
    delete persist.user;
    delete persist.pass;
  }
  writeFileSync(configFile(ctx), JSON.stringify(persist, null, 2));
  return persist;
}

function readText(p) {
  return readFileSync(p, "utf8");
}

async function httpGet(url, timeoutMs = 15000, auth = "") {
  const headers = auth ? { authorization: auth } : {};
  const res = await new Promise((resolve, reject) => {
    const req = httpGetRaw(url, { timeout: timeoutMs, headers }, (r) => {
      if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) {
        r.resume();
        return resolve(httpGet(new URL(r.headers.location, url).toString(), timeoutMs, auth));
      }
      if (!r.statusCode || r.statusCode >= 400) {
        r.resume();
        if (r.statusCode === 401) {
          return reject(
            new Error(
              `401 Unauthorized from ${url} - go2rtc has api.username/api.password and this request had no (or stale) credentials.\n` +
                "Precedence: CAM_USER/CAM_PASS > <project>/.pi/cam.json > ~/.pi/agent/cam.json > ~/.pi/agent/cam.env > ~/.pi/agent/cam/go2rtc.yaml.\n" +
                "go2rtc only gates NON-loopback callers, so a request that succeeds from 127.0.0.1 on the host proves nothing about this route.",
            ),
          );
        }
        return reject(new Error(`HTTP ${r.statusCode ?? "??"} from ${url}`));
      }
      const chunks = [];
      r.on("data", (c) => chunks.push(c));
      r.on("end", () => resolve({ status: r.statusCode, headers: r.headers, buffer: Buffer.concat(chunks) }));
      r.on("error", reject);
    });
    req.on("timeout", () => {
      req.destroy(new Error(`timeout after ${timeoutMs}ms: ${url}`));
    });
    req.on("error", reject);
  });
  return res;
}

async function getJson(url, timeoutMs = 8000, auth = "") {
  const res = await httpGet(url, timeoutMs, auth);
  return JSON.parse(res.buffer.toString("utf8"));
}

async function probeHosts(cfg) {
  const errs = [];
  for (const host of cfg.hosts) {
    try {
      const info = await getJson(`${host}/api`, 3000, cfg.auth ?? "");
      return { host, info, errors: errs, auth: cfg.user ? { user: cfg.user, source: cfg.credsSource } : null };
    } catch (e) {
      // A 401 is not "the service is down" and must not be reported as one: it means the route works and the
      // credentials are missing or stale. Collapsing both into "no service answering" sends you to restart a
      // service that is running fine.
      errs.push(`${host}: ${e.message.split("\n")[0]}`);
    }
  }
  return { host: null, info: null, errors: errs };
}

async function activeHost(ctx, cfg) {
  const hit = await probeHosts(cfg);
  if (!hit.host) {
    // Same distinction as probe: 401 means the route is alive and the credentials are not. Telling someone to
    // re-run Install because a gated service refused their header is how a five-second fix turns into an hour.
    const gated = hit.errors.some((e) => e.includes("401"));
    const head = gated
      ? `the cam service ANSWERS but rejects this request (401). Credentials: ${cfg.user ? `sent user '${cfg.user}' from ${cfg.credsSource} - wrong or stale` : "none found"}.`
      : "no cam service answering.";
    const tail = gated
      ? "The host prints the current api.username/api.password with: cam-host.ps1 -Cmd Status"
      : "On Windows: powershell -NoProfile -ExecutionPolicy Bypass -File <this package>\\tools\\cam-host.ps1 -Cmd Install, then -Cmd Start -Background";
    ctx.ui.notify(`${head}\n${hit.errors.join("\n")}\n${tail}`, "error");
  }
  return hit;
}

async function listStreams(host, auth = "") {
  const j = await getJson(`${host}/api/streams`, 8000, auth);
  return Object.entries(j ?? {}).map(([name, v]) => {
    // go2rtc v1.9.x answers { name: { producers: [{url}], consumers: [{url}] } }. Older/simplified answers
    // are a flat [{type,codec}] list. Handle both: reading only one shape is what made a broken stream list
    // print as an empty "stream " line instead of an error.
    const producers = [], consumers = [];
    if (Array.isArray(v)) {
      for (const m of v) producers.push(m?.url ?? `${m?.type ?? "?"}${m?.codec ? "/" + m.codec : ""}`);
    } else if (v && typeof v === "object") {
      for (const p of v.producers ?? []) producers.push(p?.url ?? String(p));
      for (const c of v.consumers ?? []) consumers.push(c?.url ?? String(c));
    }
    const urls = [...producers, ...consumers].join(" ");
    const found = [...new Set((urls.match(/mjpeg|h264|h265|aac|opus|raw\/gray8|raw\/yuv420p|raw\/yuv422p/gi) ?? []).map((s) => s.toLowerCase()))];
    const codecs = found.length ? found.join(" ") : urls ? "no codec named in the source URLs" : "NO producers and NO consumers - the stream exists by name and carries nothing";
    return { name, codecs, producers, consumers };
  });
}

// Where frames go. Empty -> the machine-level dir (outside every repo); a relative dir -> inside the
// project (PiChat keeps its frames in downloads/CAM because he browses them there, git-ignored); an
// absolute dir -> used as given. path.join would GLUE a second drive letter or an absolute POSIX path onto
// the cwd instead of replacing it, so absoluteness is checked first.
function dirOf(ctx, cfg) {
  const d = cfg.dir && String(cfg.dir).trim();
  if (!d) return framesDefault();
  if (isAbsolute(d)) return d;
  return join(repoOf(ctx), d);
}

function snapDir(ctx, cfg) {
  const d = dirOf(ctx, cfg);
  if (!existsSync(d)) mkdirSync(d, { recursive: true });
  return d;
}

// A stream name reaches the filesystem, and a config is not a trusted program: "../../x" as a stream name
// must not be able to write outside the frames dir. Everything that is not [A-Za-z0-9._-] becomes "_" (the
// dots stay, so a name like "cam.2" is preserved; ".." alone is harmless once separators are gone).
function safeStream(stream) {
  return String(stream ?? "cam")
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .slice(0, 64) || "cam";
}

const truthy = (v) => ["1", "on", "true", "yes"].includes(String(v ?? "").toLowerCase());

// The frame's real size, read out of the JPEG (the SOF marker) rather than out of a config guess.
// "Is the camera giving me FullHD?" has to be answerable from a frame, because go2rtc only ever scales a
// snapshot DOWN: asking for w=1920 of a 1280-wide producer does not create pixels, and a 1280x720 result
// means the host is CAPTURING 1280x720 whatever -Resolution it was told to write.
function jpegDims(buf) {
  if (!buf || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return "";
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) {
      i++;
      continue;
    }
    const m = buf[i + 1];
    // SOF0..SOF15 carry the size; DHT (0xC4), JPG (0xC8) and DAC (0xCC) sit in the same range and do not.
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      return `${buf.readUInt16BE(i + 7)}x${buf.readUInt16BE(i + 5)}`;
    }
    // Standalone markers (TEM, RSTn, SOI, EOI) have no length field to skip over.
    if (m === 0x01 || m === 0xd8 || m === 0xd9 || (m >= 0xd0 && m <= 0xd7)) {
      i += 2;
      continue;
    }
    i += 2 + buf.readUInt16BE(i + 2);
  }
  return "";
}

// A header read, not a file read: SOF is near the front even with EXIF in the way, and the frames dir can
// hold a hundred 300 kB snapshots nobody wants slurped just to list a size.
function peekDims(path) {
  let fd = 0;
  try {
    fd = openSync(path, "r");
    const buf = Buffer.alloc(8192);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return jpegDims(buf.subarray(0, n));
  } catch {
    return "";
  } finally {
    if (fd) closeSync(fd);
  }
}

function snapshotName(stream) {
  const ts = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+/, "").replace("T", "_");
  return `${safeStream(stream)}_${ts}.jpg`;
}

async function grab(ctx, cfg, stream, opts = {}) {
  const hit = await activeHost(ctx, cfg);
  if (!hit.host) return null;

  const q = new URLSearchParams({ src: stream ?? cfg.stream });
  const w = opts.w ?? cfg.w;
  const h = opts.h ?? cfg.h;
  const rotate = opts.rotate ?? cfg.rotate;
  const cache = opts.cache ?? cfg.cache;
  if (w) q.set("width", String(w));
  if (h) q.set("height", String(h));
  if (rotate) q.set("rotate", String(rotate));
  if (cache) q.set("cache", String(cache));

  try {
    const res = await httpGet(`${hit.host}/api/frame.jpeg?${q.toString()}`, 30000, cfg.auth ?? "");
    const buf = res.buffer;
    if (buf.length < 120) throw new Error(`suspiciously small frame (${buf.length} bytes)`);
    const dir = snapDir(ctx, cfg);
    const streamName = stream ?? cfg.stream;
    const name = snapshotName(streamName);
    const path = join(dir, name);
    writeFileSync(path, buf);
    // latest.jpg is the DEFAULT stream's twin - the name every doc and the old CLI use. Any other stream gets
    // its own latest-<stream>.jpg, so a screenshot cannot silently overwrite the camera's latest frame (or
    // the other way round).
    const twin = streamName === cfg.stream ? "latest.jpg" : `latest-${safeStream(streamName)}.jpg`;
    writeFileSync(join(dir, twin), buf);
    return { path, bytes: buf.length, dims: jpegDims(buf), host: hit.host, query: q.toString() };
  } catch (e) {
    // Only add the codec hint when the failure is actually a codec/stream shape. Appending it to a 401 sent
    // people off to re-run Install for an authentication problem.
    const hint = /401/.test(e.message)
      ? ""
      : "\nA JPEG snapshot needs the MJPEG codec in the stream - re-run the host with the mjpeg consumer route (the generated config already declares it).";
    ctx.ui.notify(`grab failed: ${e.message}${hint}`, "error");
    return null;
  }
}

function recentSnaps(ctx, cfg, n) {
  const dir = snapDir(ctx, cfg);
  return readdirSync(dir)
    .filter((f) => f.toLowerCase().endsWith(".jpg"))
    .map((f) => {
      const st = statSync(join(dir, f));
      return { file: f, bytes: st.size, mtime: st.mtime };
    })
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, n);
}

// ONE frame-taking function, used by /cam grab, the cam tool and bin/camshot.mjs. Two cooldown
// implementations is how the grab loop comes back - the loop that ate a session was a look that fired
// twice, not a clock that was read twice.
//
// The cooldown state is .snap.lock next to the frames it limits, so deleting the frames also resets the
// clock, which is the behaviour you would expect. policy.min = 0 means "no cooldown for this caller":
// a frame HE asked for with /cam grab is not the loop risk (and his old /cam grab had none), while the
// agent-facing paths - the tool, watch mode, the CLI - are, so they get watch_min seconds between looks.
// A skip is not an error: it returns {skipped}, names the frame that is still on disk, and takes nothing.
async function takeFrame(ctx, cfg, params = {}, policy = {}) {
  const dir = snapDir(ctx, cfg);
  const lock = join(dir, ".snap.lock");
  const minMs = Math.max(0, Number(policy.min ?? cfg.watch_min ?? 3) || 0) * 1000;
  const lastMs = existsSync(lock) ? Number(readFileSync(lock, "utf8").trim()) || 0 : 0;
  const since = Date.now() - lastMs;
  if (lastMs && since < minMs && !params.force && !policy.force) {
    const still = recentSnaps(ctx, cfg, 1)[0];
    return { skipped: true, since: Math.round(since / 1000), minSec: Math.round(minMs / 1000), path: still ? join(dir, still.file) : "", dir };
  }
  const got = await grab(ctx, cfg, params.src ?? cfg.stream, {
    w: params.w ?? cfg.w,
    h: params.h ?? cfg.h,
    rotate: params.rotate ?? cfg.rotate,
    cache: params.cache ?? cfg.cache,
  });
  if (!got) return null;
  try {
    writeFileSync(lock, String(Date.now()));
  } catch {
    /* a lock we cannot write means no cooldown, not no frame. The frame is the point. */
  }
  // A look re-arms the warm window: the frame just taken is proof the producer is alive NOW, and the next
  // look is the one that benefits from it still being alive. policy.noWarm is for a caller that is about to
  // exit (the one-shot CLI), where a holder would be opened and dropped in the same breath.
  if (!policy.noWarm) armWarm(ctx, cfg);
  return { ...got, dir };
}

// --- warm: a throwaway consumer, so ffmpeg is already running when the frame is asked for -----------------
// go2rtc starts the producer when a consumer appears and lets it exit when none is left, which is why an
// idle camera is cheap and a cold look costs ~1.3 s. `/cam warm on` opens /api/stream.mjpeg?src=<stream>,
// counts the bytes and throws them away - it is NOT a frame source (frames still come through takeFrame,
// with the cooldown and the on-disk copy intact), it only keeps the producer hot so the NEXT grab answers in
// ~50 ms.
//
// Session-scoped by construction: the window is re-armed by a look or by /cam warm on and lapses warm_idle
// seconds later, at which point the holder is destroyed and the host idles the camera out. Nothing is spawned
// and nothing outlives the process - when pi exits, the socket closes with it and the camera goes cold. That
// is why warm defaults to off: an always-hot webcam is a privacy posture, not a performance tweak, and it has
// to be something he switched on.
const warm = { req: null, until: 0, bytes: 0, frames: 0, host: "", err: "", timer: null };

const warmSecs = (cfg) => Math.max(0, Number(cfg.warm_idle ?? 120) || 0);

function warmStop() {
  if (warm.timer) {
    clearInterval(warm.timer);
    warm.timer = null;
  }
  if (warm.req) {
    try {
      warm.req.destroy();
    } catch {}
    warm.req = null;
  }
  warm.until = 0;
}

function warmHold(ctx, cfg) {
  // Re-read the config every attempt, so `/cam warm off` or a project that switched it off is honoured by a
  // holder that is already retrying.
  const c = cfg ?? loadConfig(ctx);
  if (!c.warm || Date.now() >= warm.until) return warmStop();
  activeHost(ctx, c).then((hit) => {
    if (!hit.host) {
      warm.err = "no host answers";
      return;
    }
    warm.host = hit.host;
    const q = new URLSearchParams({ src: c.stream });
    const req = httpGetRaw(
      `${hit.host}/api/stream.mjpeg?${q.toString()}`,
      { headers: c.auth ? { Authorization: c.auth } : {} },
      (res) => {
        if (res.statusCode !== 200) {
          // A named reason, not a silent retry: 404 here means this go2rtc does not serve that endpoint, and
          // a holder that never says so looks like a warm camera that never got warm.
          warm.err = `stream.mjpeg answered ${res.statusCode}`;
          res.resume();
          warm.req = null;
          return;
        }
        warm.err = "";
        res.on("data", (chunk) => {
          warm.bytes += chunk.length; // counted so /cam warm status can prove it is really consuming
          warm.frames++;
        });
        res.on("end", () => {
          warm.req = null;
        });
        res.on("error", () => {
          warm.req = null;
        });
      },
    );
    req.on("error", (e) => {
      warm.err = e.message;
      warm.req = null;
    });
    warm.req = req;
  });
}

// One interval does both jobs: expire the window, and re-open a holder go2rtc closed mid-window (it drops idle
// MJPEG consumers, and a holder that gives up on the first close stops warming exactly when warming was the
// point). One interval, one holder, one clock - a second implementation of "is it warm" is how this feature
// would get a second bug.
function warmTick(ctx) {
  const cfg = loadConfig(ctx);
  if (!cfg.warm || Date.now() >= warm.until || !warmSecs(cfg)) {
    if (warm.req || warm.timer) {
      warmStop();
      ctx.ui?.notify?.("cam warm: window lapsed - the camera is cold again", "info");
    }
    return;
  }
  if (!warm.req) warmHold(ctx, cfg);
}

function armWarm(ctx, cfg) {
  if (!cfg.warm) return false;
  const secs = warmSecs(cfg);
  if (!secs) return false;
  warm.until = Date.now() + secs * 1000;
  if (!warm.timer) warm.timer = setInterval(() => warmTick(ctx), 5000);
  if (!warm.req) warmHold(ctx, cfg);
  return true;
}

function warmStatus(ctx, cfg) {
  const left = warm.req || warm.timer ? Math.max(0, Math.round((warm.until - Date.now()) / 1000)) : 0;
  return {
    on: !!cfg.warm,
    holding: !!warm.req,
    left,
    host: warm.host,
    bytes: warm.bytes,
    chunks: warm.frames,
    idle: warmSecs(cfg),
    err: warm.err,
  };
}

export { probeHosts, listStreams, grab, takeFrame, recentSnaps, loadConfig, dirOf, stateHome, globalConfigFile, globalEnvFile, jpegDims, peekDims, armWarm, warmStop, warmStatus };

export default function (pi) {
  if (tui) {
    const { Box, Text } = tui;
    pi.registerEntryRenderer("cam-report", (entry, { expanded }, theme) => {
      const d = entry.data ?? { title: "cam", lines: [] };
      const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
      box.addChild(new Text(theme.bold(d.title), 0, 0));
      for (const line of d.lines) box.addChild(new Text(line, 0, 0));
      if (!expanded && d.lines.length > 20) {
        box.addChild(new Text(theme.fg("dim", `(${d.lines.length - 20} more lines - expand)`), 0, 0));
      }
      return box;
    });
  }

  const show = (ctx, title, lines) => {
    if (tui) pi.appendEntry("cam-report", { title, lines });
    else ctx.ui.notify(`${title}\n${lines.join("\n")}`, "info");
  };

  pi.registerCommand("cam", {
    description: "Host webcam (go2rtc): /cam list | grab [stream] [w= h= rotate= cache=] | latest [n] | watch on|off | warm on|off|status | probe | set k=v | help",
    getArgumentCompletions: (prefix) => {
      const subs = ["list", "grab", "latest", "watch", "warm", "probe", "set", "help"].map((s) => ({ value: s, label: s }));
      const hit = subs.filter((s) => s.value.startsWith(prefix));
      return hit.length ? hit : null;
    },
    handler: async (args, ctx) => {
      const cfg = loadConfig(ctx);
      const tokens = args.trim().split(/\s+/).filter(Boolean);
      const head = (tokens[0] ?? "help").toLowerCase();

      if (head === "help") {
        return show(ctx, "/cam — the webcam service", [
          "probe                 which route to the host service answers",
          "list                  streams and their codecs",
          "grab [stream] [opts]  one JPEG into " + dirOf(ctx, cfg) + " (w= h= rotate= cache=)",
          "latest [n]            snapshots already on disk",
          "watch on|off|status   one frame per exchange he started (armed by a typed message, fired at agent_settled)",
          "warm on|off|status    hold the producer open between looks (~1.3s cold grab -> ~50ms warm grab); cools off warm_idle seconds after the last look",
          "set k=v               stream dir w h rotate cache hosts user pass watch_min warm warm_idle",
          `tool                    cam(src w h rotate cache force) - one live frame returned as an image`,
          `tool                    screen(rotate cache force) - one screenshot per Windows monitor as images`,
          `config (project)      ${configFile(ctx)}`,
          `config (machine)      ${globalConfigFile()}`,   // <  project <  CAM_* env; see docs/cam.md
          `state home            ${stateHome()} (frames, go2rtc.yaml) - CAM_STATE_DIR moves it`,
          `cooldown              ${Math.round(Math.max(0, Number(cfg.watch_min ?? 3)) || 0)}s between looks for the tool, watch and the CLI (/cam grab is he asking, so it is not throttled)`,
          `warm                  ${cfg.warm ? `ON - producer held open, ${warmSecs(cfg)}s after the last look (status: ${warmStatus(ctx, cfg).holding ? "holding" : "not holding"})` : "OFF - every look pays a cold start (~1.3s on this host)"}`,
          `credentials           ${cfg.user ? `user '${cfg.user}' from ${cfg.credsSource}` : "none - the service is not gated, or the YAML has no api.username"}`,
          `service               go2rtc on the Windows host, port 1984 (tools/cam-host.ps1 in this package)`,
        ]);
      }

      if (head === "probe") {
        const hit = await probeHosts(cfg);
        if (!hit.host) {
          const gated = hit.errors.some((e) => e.includes("401"));
          return ctx.ui.notify(
            gated
              ? `the service ANSWERS but rejects this request: 401 Unauthorized.\n${hit.errors.join("\n")}\nCredentials: ${cfg.user ? `sent user '${cfg.user}' from ${cfg.credsSource} - it is wrong or stale` : "none were found"}. The host prints the current ones with -Cmd Status.`
              : `no cam service answering:\n${hit.errors.join("\n")}`,
            "error",
          );
        }
        const lines = [`up via ${hit.host}`, `go2rtc ${hit.info?.version ?? "?"}`];
        if (hit.auth) lines.push(`  authenticated as '${hit.auth.user}' (credentials from ${hit.auth.source})`);
        else lines.push("  no credentials sent (this route answered without them)");
        try {
          for (const s of await listStreams(hit.host, cfg.auth ?? "")) lines.push(`  ${s.name}  ${s.codecs}`);
        } catch {}
        return show(ctx, "/cam probe", lines);
      }

      if (head === "list") {
        const hit = await activeHost(ctx, cfg);
        if (!hit.host) return;
        const streams = await listStreams(hit.host, cfg.auth ?? "");
        // The capture size the service was told to use, read off the source line. It is the answer to "is
        // this camera FullHD?" before spending a look on it; an exec: producer (the screen streams) picks its
        // size at runtime, so it has none and says so.
        return show(
          ctx,
          `/cam list — ${streams.length} stream(s) on ${hit.host}`,
          streams.map((s) => {
            const cap = (s.producers.join(" ").match(/video_size=(\d+x\d+)/i) ?? [])[1] ?? "size decided by the producer";
            return `  ${s.name}  ${s.codecs}  capture=${cap}`;
          }),
        );
      }

      if (head === "grab") {
        const params = {};
        let stream = null;
        for (const t of tokens.slice(1)) {
          const m = t.match(/^(\w+)=(.+)$/);
          if (m) params[m[1].toLowerCase()] = m[2];
          else stream = t;
        }
        if (stream) params.src = stream;
        // min 0: a grab HE typed is not the loop risk, and /cam grab never had a cooldown. It still stamps
        // .snap.lock, so a tool call right after it correctly reports "a frame was just taken".
        const got = await takeFrame(ctx, cfg, params, { min: 0 });
        if (!got) return;
        return show(ctx, "/cam grab", [
          `saved ${got.path}`,
          `${got.dims || "?"} · ${got.bytes} bytes from ${got.host} (${got.query})`,
          `read it with the read tool: ${got.path}`,
        ]);
      }

      if (head === "latest") {
        const n = Number(tokens[1] ?? 5) || 5;
        const snaps = recentSnaps(ctx, cfg, n);
        if (!snaps.length) return ctx.ui.notify(`no snapshots in ${dirOf(ctx, cfg)} yet`, "info");
        return show(
          ctx,
          `/cam latest — ${snaps.length} newest in ${dirOf(ctx, cfg)}`,
          snaps.map((s) => {
            const d = peekDims(join(dirOf(ctx, cfg), s.file)) || "?";
            return `  ${s.file}  ${d.padEnd(11)} ${Math.round(s.bytes / 1024)} kB  ${s.mtime.toISOString().slice(0, 19).replace("T", " ")}`;
          }),
        );
      }

      if (head === "warm") {
        const mode = (tokens[1] ?? "status").toLowerCase();
        if (mode === "on") cfg.warm = true;
        else if (mode === "off") cfg.warm = false;
        // "on" with a zero window is a switch that can never do anything: it would save warm=true, arm
        // nothing and report ON forever. Give it the default window instead and say so in the status line.
        if (mode === "on" && !warmSecs(cfg)) cfg.warm_idle = DEFAULTS.warm_idle;
        if (mode !== "status") saveConfig(ctx, cfg);
        if (mode === "off") warmStop();
        if (mode === "on") armWarm(ctx, cfg);
        const s = warmStatus(ctx, cfg);
        const lines = [
          s.on
            ? `warm ON  ${s.holding ? `holding now on ${s.host}` : "not holding yet - it arms on the next look, or re-run /cam warm on"}`
            : "warm OFF  no holder open - every look pays the cold start",
          `window              ${s.idle}s after the last look (then the holder closes and the host idles the producer out)`,
          `consumed            ${s.bytes ? `${Math.round(s.bytes / 1024)} kB in ${s.chunks} chunk(s) - counted and thrown away, it is not a frame source` : "nothing yet"}`,
          `measured on this host  1.10-1.52s cold grab vs 0.046-0.078s with a consumer open; cache=10s does not rescue a dead producer (1.07s)`,
        ];
        if (s.err) lines.push(`last holder error   ${s.err}`);
        lines.push(`holder              GET /api/stream.mjpeg?src=${cfg.stream} on ${s.host || cfg.hosts[0]}, bytes discarded`);
        return show(ctx, `/cam warm`, lines);
      }

      if (head === "watch") {
        const mode = (tokens[1] ?? "status").toLowerCase();
        if (mode === "on") cfg.watch = true;
        else if (mode === "off") cfg.watch = false;
        if (mode !== "status") saveConfig(ctx, cfg);
        return ctx.ui.notify(`cam watch: ${cfg.watch ? `ON - one frame per exchange you started, at most one per ${Math.round(Math.max(0, Number(cfg.watch_min ?? 3)) || 0)}s` : "OFF"}`, "info");
      }

      if (head === "set") {
        let typedCreds = false;
        for (const t of tokens.slice(1)) {
          const m = t.match(/^(\w+)=(.*)$/);
          if (!m) continue;
          const k = m[1].toLowerCase();
          const v = m[2];
          if (k === "hosts") cfg.hosts = v.split(",");
          else if (["w", "h", "rotate", "watch_min", "warm_idle"].includes(k)) cfg[k] = Number(v) || 0;
          else if (k === "warm") cfg.warm = truthy(v);
          else cfg[k] = v;
          if (k === "user" || k === "pass") typedCreds = true;
        }
        // He typed them, so they are his setting and they persist. Without this, a password the loader had
        // already found in the host YAML marks cfg.derivedCreds and saveConfig throws away the user=/pass=
        // he just typed - the opposite of "explicit wins", and the old behaviour.
        if (typedCreds) cfg.derivedCreds = false;
        // Report what was WRITTEN, not cfg: cfg carries `auth` (the Basic header, i.e. the password in
        // base64) and printing it put a secret in the transcript.
        const persisted = saveConfig(ctx, cfg);
        // warm is a live thing, not just a value in a file. Without this, `set warm=off` would leave the
        // holder consuming until its window happened to lapse.
        if (cfg.warm) armWarm(ctx, cfg);
        else warmStop();
        return ctx.ui.notify(`cam config saved: ${JSON.stringify(persisted)}`, "info");
      }

      return ctx.ui.notify(`unknown /cam subcommand: ${head} (try /cam help)`, "error");
    },
  });

  // The cam TOOL. It exists because the command path made the agent grab a file and then REMEMBER to read
  // it, and the failure that produces is not a missing frame - it is a claim about his body presented as
  // observation. Tool results may carry image blocks: pi's own read tool does exactly this
  // (dist/core/tools/read.js: `return image ? { type: "image", data, mimeType, note } : text`), so the frame
  // and the path it also came from arrive in one result.
  //
  // The cooldown is INSIDE the tool rather than left to judgement, because the failure mode of an agent that
  // can look is an agent that looks constantly: a frame is ~100 kB (~137 kB as base64 in the context) and a
  // self-feeding grab loop already ate one session. A global tool is a wider surface than one project's
  // slash command, so the guard matters more here, not less.
  //
  // promptGuidelines bullets are appended flat to <rules> with no tool name on them, so every bullet has to
  // name `cam` or it reads like advice about something else.
  pi.registerTool({
    name: "cam",
    label: "Look",
    description: "Grab ONE live frame from the host webcam and return it as an image.",
    promptSnippet: "Take one live webcam frame and return it as an image",
    promptGuidelines: [
      "Use cam when a claim about his body, clothing, posture or the room has to be a fact rather than an assumption; describe only what the returned frame shows.",
      "Use cam at most once per thing worth looking at; a skipped grab (cooldown) is not an error and is not a reason to retry.",
    ],
    parameters: Type.Object({
      src: Type.Optional(Type.String({ description: "stream name (default: the cam config's stream)" })),
      w: Type.Optional(Type.Number({ description: "width (0 = the service's own default)" })),
      h: Type.Optional(Type.Number({ description: "height (0 = the service's own default)" })),
      rotate: Type.Optional(Type.Number({ description: "degrees, 0/90/180/270" })),
      cache: Type.Optional(Type.String({ description: 'go2rtc cache window, e.g. "10s"' })),
      force: Type.Optional(Type.Boolean({ description: "ignore the cooldown. A skip is not an error - reaching for this is the behaviour the cooldown exists to stop." })),
    }),
    // sequential, not parallel: two cam calls in the same round would both pass the cooldown check before
    // either one had written the lock, and the second would produce the second frame the guard exists to
    // prevent.
    executionMode: "sequential",
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const cfg = loadConfig(ctx);
      // Same function, same cooldown, same clock as /cam grab and bin/camshot.mjs.
      const got = await takeFrame(ctx, cfg, params ?? {});
      if (!got) {
        return {
          content: [{ type: "text", text: "cam: no frame. Run /cam probe; name the failure instead of retrying." }],
          details: { ok: false, skipped: false, path: "", bytes: 0, dims: "", host: "" },
        };
      }
      if (got.skipped) {
        return {
          content: [{ type: "text", text: `SKIPPED: a frame was taken ${got.since}s ago (${got.path} is still on disk). Not an error.` }],
          details: { ok: true, skipped: true, path: got.path, bytes: 0, dims: peekDims(got.path), host: "" },
        };
      }
      const b64 = readFileSync(got.path).toString("base64");
      return {
        content: [
          // The size goes in the text half, not only in details: "the camera is giving 1280x720, not the
          // 1920x1080 the host config asked for" is a fact the agent can act on in the same turn.
          { type: "text", text: `frame ${got.path} (${got.dims || "?"}, ${got.bytes} bytes) from ${got.host}` },
          { type: "image", data: b64, mimeType: "image/jpeg" },
        ],
        details: { ok: true, skipped: false, path: got.path, bytes: got.bytes, dims: got.dims, host: got.host },
      };
    },
  });

  // The screen TOOL: the same frame machinery, pointed at the desktop stream the host helper writes into the
  // go2rtc config (exec + gdigrab = ffmpeg's Windows desktop capture; the whole virtual desktop, every monitor
  // stitched, scaled to 2560 wide). Two facts about that stream shape what this can do:
  //   - go2rtc refuses exec: producers added through its API (PUT /api/streams -> 400 "source from insecure
  //     producer"), so the stream can ONLY come from the config file. A host installed before this feature
  //     needs one `camhost -Cmd Install`; the failure message below says so instead of "no frame".
  //   - the producer is a snapshot feed at 1 fps and exits when nothing consumes it: idle costs nothing, and
  //     the first grab after idle costs ~2 s while ffmpeg starts. The cooldown is the same .snap.lock, so
  //     cam and screen share one look budget - two implementations of "how often may I look" is how the loop
  //     the cooldown exists for comes back.
  //
  // promptGuidelines are appended flat to <rules> with no tool name on them, so every bullet names `screen`.
  pi.registerTool({
    name: "screen",
    label: "Screen",
    description: "Grab ONE screenshot of each Windows monitor and return them as images (one per monitor, detected at runtime).",
    promptSnippet: "Take one screenshot of the host's Windows desktop (one image per monitor)",
    promptGuidelines: [
      "Use screen when what is on the Windows desktop has to be a fact rather than an assumption (a window, an error, a layout); describe only what the screenshot shows.",
      "Use screen at most once per thing worth looking at; a skipped grab (cooldown) is not an error and is not a reason to retry.",
      "A screen grab can contain private text and credentials - report what the task needs and do not copy secrets or personal content into the transcript.",
    ],
    parameters: Type.Object({
      rotate: Type.Optional(Type.Number({ description: "degrees, 0/90/180/270" })),
      cache: Type.Optional(Type.String({ description: 'go2rtc cache window, e.g. "10s" - how stale the screenshots may be' })),
      force: Type.Optional(Type.Boolean({ description: "ignore the cooldown. A skip is not an error - reaching for this is the behaviour the cooldown exists to stop." })),
    }),
    executionMode: "sequential", // multiple grabs in one round must not race on the cooldown
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const cfg = loadConfig(ctx);

      // Probe available per-monitor streams. Try screen-1 through screen-4 and grab from each.
      // Use the first grab for cooldown checking, then grab the rest with force to bypass cooldown.
      const images = [];
      const sizes = [];
      let firstError = null;
      let firstSkipped = null;

      // Don't pass w (width) to per-monitor grabs - each monitor is captured at its native resolution
      const { w: _w, ...safeParams } = params ?? {};

      for (let i = 1; i <= 4; i++) {
        const streamName = `screen-${i}`;
        const grabOpts = { ...safeParams, src: streamName };
        // For the first monitor, respect cooldown. For subsequent ones, force.
        if (i > 1) grabOpts.force = true;

        const got = await takeFrame(ctx, cfg, grabOpts);
        if (!got) {
          if (!firstError) firstError = streamName;
          continue; // stream not available or error — stop probing
        }
        if (got.skipped) {
          if (!firstSkipped) firstSkipped = got;
          // If the first monitor was skipped, skip the whole tool call
          if (i === 1) break;
          continue;
        }

        // Got a valid frame
        const b64 = readFileSync(got.path).toString("base64");
        images.push({ type: "image", data: b64, mimeType: "image/jpeg" });
        sizes.push(got.dims || "?");
      }

      // If we got at least one image, return them all
      if (images.length > 0) {
        const textParts = [];
        const uniq = [...new Set(sizes)];
        textParts.push(`${images.length} monitor screenshot(s)${uniq.length ? ` [${uniq.join(", ")}]` : ""}`);
        return {
          content: [
            { type: "text", text: textParts.join("\n") },
            ...images,
          ],
          details: { ok: true, skipped: false, monitors: images.length, path: "", bytes: 0, dims: uniq.join(" "), host: "" },
        };
      }

      // No images at all
      if (firstError) {
        return {
          content: [
            {
              type: "text",
              text: `screen: no screenshot (stream ${firstError} unavailable). Run /cam probe; a host installed before the per-monitor streams existed needs \`camhost -Cmd Install\` once. Name the failure instead of retrying.`,
            },
          ],
          details: { ok: false, skipped: false, path: "", bytes: 0, host: "" },
        };
      }
      if (firstSkipped) {
        return {
          content: [{ type: "text", text: `SKIPPED: a frame was taken ${firstSkipped.since}s ago (${firstSkipped.path} is still on disk). Not an error.` }],
          details: { ok: true, skipped: true, path: firstSkipped.path, bytes: 0, host: "" },
        };
      }

      return {
        content: [{ type: "text", text: "screen: no screenshots. Unknown cause." }],
        details: { ok: false, skipped: false, path: "", bytes: 0, host: "" },
      };
    },
  });

  // Watch mode: ONE frame per exchange that he actually started, fired at agent_settled.
  //
  // The first version grabbed on message_end when role=assistant. That is the loop he stopped on 2026-11-28:
  // one agent run emits an assistant message PER TOOL ROUND, so a single reply that made five tool calls
  // queued five followUps, each followUp started a new run, and that run's assistant messages armed five
  // more - a self-feeding chain that filled the context with ~100 kB images until he interrupted it. Three
  // guards, because no single one of them is enough:
  //   armed        - only a message he typed (or an RPC prompt) re-arms watch; our own followUp never does
  //   agent_settled - fires once, when pi will not continue automatically; not once per assistant message
  //   watch_min    - a cooldown, so five quick exchanges from him still cannot produce five frames. The
  //                  clock is .snap.lock in the frames dir (takeFrame), not a variable in here: a frame the
  //                  CLI or the tool took counts against it too. watch.last was the old clock and it is
  //                  gone - a per-process clock is a second cooldown implementation.
  pi.on("input", async (event, ctx) => {
    if (ctx) watch.ctx = ctx;
    const text = typeof event?.text === "string" ? event.text : String(event?.prompt ?? "");
    if (event?.source === "extension" || text.startsWith("[cam watch]")) watch.selfStarted = true;
    else watch.armed = true;
  });

  // Secondary arming: a real user message reaching the session by any path re-arms watch, so watch cannot
  // silently die if the input event is skipped (queued messages, resumed sessions).
  pi.on("message_end", async (event, ctx) => {
    if (ctx) watch.ctx = ctx;
    if (event?.message?.role !== "user") return;
    const content = event.message.content;
    const text = Array.isArray(content)
      ? content.map((p) => (typeof p === "string" ? p : p?.text ?? "")).join(" ")
      : String(content ?? "");
    if (!text.startsWith("[cam watch]")) watch.armed = true;
  });

  pi.on("agent_settled", async (event, ctx) => {
    const c = ctx ?? watch.ctx;
    const startedByUs = watch.selfStarted;
    watch.selfStarted = false;
    if (!c?.cwd) return;
    if (event?.aborted) {
      // He stopped the run. Taking a frame and pushing a follow-up onto an interrupted session is exactly
      // the behaviour he just had to interrupt.
      watch.armed = false;
      return;
    }
    const cfg = loadConfig(c);
    if (!cfg.watch) {
      watch.armed = false;
      return;
    }
    if (startedByUs) {
      // Never chain onto our own follow-up. That single rule is what kills the loop.
      watch.armed = false;
      return;
    }
    if (!watch.armed) return;
    watch.armed = false;
    const got = await takeFrame(c, cfg, { src: cfg.stream }, { min: cfg.watch_min });
    if (!got) return;
    if (got.skipped) {
      c.ui?.notify(`cam watch: skipped - a frame was taken ${got.since}s ago (watch_min=${got.minSec}s)`, "info");
      return;
    }
    c.ui?.notify(`cam watch: ${got.path} (${got.dims || "?"}, ${Math.round(got.bytes / 1024)} kB)`, "info");
    pi.sendUserMessage(`[cam watch] fresh frame: ${got.path} — read it before you answer about his body or the room.`, {
      deliverAs: "followUp",
    });
  });
}
