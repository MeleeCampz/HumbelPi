#!/usr/bin/env node
/**
 * camprobe — is the webcam service actually usable? Run from any folder, no pi needed.
 *
 *   camprobe [host...]
 *   camprobe http://192.168.178.96:1984
 *
 * Answers, in order: which routes answer from here, what go2rtc reports, what streams exist, whether a JPEG
 * snapshot comes back, and where it landed. It is the diagnostic that separates "the service is down" from
 * "the config parsed but the stream is broken" from "the camera is busy" - the three faults a 404 cannot
 * tell you apart.
 *
 * The snapshot here deliberately bypasses the cooldown: a diagnostic that refuses to look because a frame was
 * taken ten seconds ago is not a diagnostic.
 *
 * Like camshot, this imports the extension directly and so needs `typebox` resolvable (a host clone:
 * tools/mklink.bat). Inside a container it says so instead of dumping a resolver stack trace.
 */

let probeHosts, listStreams, grab, loadConfig, dirOf;
try {
  ({ probeHosts, listStreams, grab, loadConfig, dirOf } = await import("../extensions/cam.mjs"));
} catch (e) {
  if (String(e?.code ?? "").includes("MODULE_NOT_FOUND") && /typebox/.test(String(e?.message))) {
    console.error(
      "camprobe: extensions/cam.mjs needs `typebox` resolvable from this copy of the package, and it is not.\n" +
        "  On a host clone: run tools/mklink.bat once (it links pi's own packages into node_modules).\n" +
        "  Inside a pi sandbox: use the `cam` tool or /cam probe - pi supplies typebox to extensions it loads,\n" +
        "  but not to a bare `node bin/...`.",
    );
    process.exit(2);
  }
  throw e;
}

const project = process.cwd();
const cfg = { ...loadConfig({ cwd: project }) };
if (process.argv[2]) cfg.hosts = process.argv.slice(2);

const ctx = { cwd: project, ui: { notify: (m, l) => console.log(`[${l}] ${m}`) } };

console.log("routes tried:", cfg.hosts.join("  "));
console.log("frames to:  ", dirOf(ctx, cfg));
console.log("credentials:", cfg.user ? `user '${cfg.user}' from ${cfg.credsSource}` : "none (the service must be ungated, or this consumer cannot see ~/.pi/agent/cam/go2rtc.yaml or cam.env)");
const hit = await probeHosts(cfg);
if (!hit.host) {
  console.log("\nDOWN - no route answered:");
  hit.errors.forEach((e) => console.log("  " + e));
  console.log("\nOn Windows: camhost -Cmd Start -Background   (or -Cmd Status for what it thinks it is running)");
  process.exit(1);
}

const info = hit.info ?? {};
console.log(`\nUP via ${hit.host}`);
console.log(`  go2rtc ${info.version}  revision ${info.revision}`);
console.log(`  config  ${info.config_path ?? "?"}   <- this is where the service was installed from`);

let streams = [];
try {
  streams = await listStreams(hit.host, cfg.auth ?? "");
  if (!streams.length) {
    console.log("\nNO STREAMS - the YAML did not parse, so the service is serving nothing.");
    console.log("Read the host log named above (cam-host.log next to that config) for: yaml: line N: ...");
  } else {
    for (const s of streams) {
      const cap = (s.producers.join(" ").match(/video_size=(\d+x\d+)/i) ?? [])[1];
      console.log(`  stream ${s.name}  codecs: ${s.codecs}${cap ? `  capture=${cap}` : "  capture=decided by the producer"}`);
      for (const p of s.producers) console.log(`      producer ${p}`);
      for (const c of s.consumers) console.log(`      consumer ${c}`);
    }
  }
} catch (e) {
  console.log("  /api/streams failed: " + e.message);
}

console.log("");
const got = await grab(ctx, cfg, cfg.stream);
if (!got) {
  console.log("SNAPSHOT FAILED. Causes, in order: config did not parse (no stream), wrong device name");
  console.log("(camhost -Cmd Devices), camera held by another app, no MJPEG codec in the stream.");
  process.exit(1);
}
console.log(`SNAPSHOT OK  ${got.path}  ${got.dims || "?"}  ${got.bytes} bytes`);
// Asked-for size vs arrived size, because the two are different facts and only one of them is the camera.
// go2rtc scales a snapshot DOWN and never up: a 1280-wide frame off a source line that says 1920x1080 means
// something scaled, and a 1280-wide frame off a source line that says 1280x720 means the host is CAPTURING
// 720p - re-run `camhost -Cmd Install -Resolution auto` if the camera can do better.
const mine = streams.find((s) => s.name === cfg.stream);
const want = mine && (mine.producers.join(" ").match(/video_size=(\d+x\d+)/i) ?? [])[1];
if (want && got.dims) {
  console.log(`  asked for ${want} in the source line, got ${got.dims}${want === got.dims ? " - the capture size and the frame agree" : " - they disagree (a snapshot is scaled DOWN only, never up)"}`);
} else if (got.dims) {
  console.log(`  frame is ${got.dims}; this producer names no video_size (an exec: source picks its own size at runtime)`);
}
console.log("Read it with the read tool - that is what a vision model sees.");
