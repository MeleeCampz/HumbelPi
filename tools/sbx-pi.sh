#!/usr/bin/env bash
# Launch a ready-to-work pi sandbox for any folder: mounts the folder as the
# workspace, wires the local model (Unsloth Studio, or Strata as fallback), and prints the attach command.
#
# Usage: tools/sbx-pi.sh [--new] [--gc] [folder] [sandbox-name]
#   folder        defaults to the current directory — run it from anywhere
#   sandbox-name  defaults to pi-<folder basename>
#   --new         start a fresh pi session instead of continuing the last one
#   --gc          deep-clean the sandbox (all caches incl. HF models &
#                 Playwright browsers, /tmp older than a day) instead of the
#                 light cleanup that runs on every launch
#
# Re-running for an existing sandbox skips creation and just re-provisions.
# In an interactive terminal, drops you straight into pi (sbx run) when done —
# by default it continues the last session in that folder (pi --continue);
# with no prior session it simply starts fresh.
set -euo pipefail

# bash.exe launched directly from PowerShell inherits a minimal PATH without
# Git Bash's own tool dirs — add them so basename/tr/awk/grep resolve.
export PATH="/usr/bin:/bin:$PATH"

# The interactive shell's PATH may lack sbx — resolve it with a Windows fallback
# (Docker Sandboxes' default install dir), else fail with a clear message.
if command -v sbx >/dev/null 2>&1; then
  SBX="sbx"
elif [ -n "${LOCALAPPDATA:-}" ] && [ -f "$LOCALAPPDATA/DockerSandboxes/bin/sbx.exe" ]; then
  SBX="$LOCALAPPDATA/DockerSandboxes/bin/sbx.exe"
else
  echo "error: sbx not found on PATH (looked in \$LOCALAPPDATA/DockerSandboxes/bin too). Install Docker Sandboxes or add it to PATH." >&2
  exit 1
fi

NEW=0; GC=0; POSITIONAL=()
for arg in "$@"; do
  case "$arg" in
    --new) NEW=1 ;;
    --gc) GC=1 ;;
    *) POSITIONAL+=("$arg") ;;
  esac
done
FOLDER="${POSITIONAL[0]:-$PWD}"
[ -d "$FOLDER" ] || { echo "not a directory: $FOLDER" >&2; exit 1; }

BASE=$(basename "$FOLDER")
NAME="${POSITIONAL[1]:-pi-$(echo "$BASE" | tr -cd 'A-Za-z0-9-')}"
if [ "$NEW" -eq 1 ]; then PI_ARGS=""; else PI_ARGS="--continue"; fi
DIR="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$DIR/.." && pwd)"

# HumbelPi ships with every sandbox: the repo is mounted read-only (unless it
# IS the workspace) and installed into the sandbox's pi.
HUMBLE_MOUNT=()
[ "$(readlink -f "$FOLDER")" != "$REPO" ] && HUMBLE_MOUNT=("$REPO:ro")

if "$SBX" ls | awk '{print $1}' | grep -qx "$NAME"; then
  echo "[exists] sandbox $NAME already exists — re-provisioning only"
else
  # The pi kit asks interactively whether to bind an Anthropic credential at
  # create time. We run a local model, so detach stdin: sbx takes the default
  # (no binding) without prompting and just notes the credential was not
  # injected. (Only create loses its stdin — the later attach keeps the TTY.)
  # --env HUMBLE_PI_YOLO=1: yolo-by-default (one of three signals — see
  # yoloDefaultOn() in extensions/lib/session-state.ts). In a proper sandbox the
  # container IS the isolation boundary, so the path-sandbox guard would only add
  # noise. Baked in at create time so every attach method picks it up; sandboxes
  # created before this flag existed still get yolo ON via SANDBOX_NAME / /run/sandbox
  # detection, so no re-creation is needed.
  "$SBX" create --name "$NAME" --env HUMBLE_PI_YOLO=1 "docker.io/sbx/pi-kit:latest" "$FOLDER" "${HUMBLE_MOUNT[@]}" </dev/null
fi

# --- disk guard -------------------------------------------------------------
# The sandbox root FS is a fixed ~20G overlay. Agent sessions fill it with
# package caches (uv, pip) and /tmp venvs/eval data until the VM won't even
# boot (ENOSPC at overlayfs mount time → "docker daemon failed to start").
# Light cleanup on every launch; --gc for a deep clean.
# bash -c wrapper: sbx exec rewrites bare absolute-path args (a lone "/")
# through MSYS path translation when launched from Git Bash.
# Retries: the first exec after creation can race the cold VM boot.
UP=0
for _ in 1 2 3 4 5; do
  "$SBX" exec "$NAME" -- bash -c 'df -h /' >/dev/null 2>&1 && { UP=1; break; }
  sleep 6
done
if [ "$UP" -ne 1 ]; then
  echo "error: sandbox $NAME will not start — its root FS is likely full." >&2
  echo "Recreate it (host workspace files are safe):  sbx rm $NAME && sbxpi" >&2
  exit 1
fi
if [ "$GC" -eq 1 ]; then
  echo "[gc] deep-cleaning caches and /tmp in $NAME"
  "$SBX" exec "$NAME" -- bash -c 'rm -rf "$HOME/.cache/pip" "$HOME/.cache/uv" "$HOME/.cache/huggingface" "$HOME/.cache/ms-playwright"; find /tmp -mindepth 1 -maxdepth 1 -mtime +0 -exec rm -rf {} + 2>/dev/null' || true
else
  "$SBX" exec "$NAME" -- bash -c 'rm -rf "$HOME/.cache/pip" "$HOME/.cache/uv"; find /tmp -mindepth 1 -maxdepth 1 -mtime +3 -exec rm -rf {} + 2>/dev/null' || true
fi
PCT=$("$SBX" exec "$NAME" -- bash -c 'df --output=pcent /' 2>/dev/null | tail -1 | tr -dc '0-9' || true)
if [ -n "$PCT" ] && [ "$PCT" -ge 80 ]; then
  echo "[warn] sandbox root FS at ${PCT}% — try: sbxpi --gc (deep clean), or recreate: sbx rm $NAME && sbxpi"
fi

bash "$DIR/sbx-local-model.sh" "$NAME"

# --- built-in provider config for the container ------------------------------
# pi ships built-in providers (openrouter, anthropic, openai, groq, etc.) whose
# API keys live in ~/.pi/agent/auth.json and whose model catalogs live in
# ~/.pi/agent/models-store.json. The sandbox's environment is frozen at sbx
# create time, so env-var-only keys (OPENROUTER_API_KEY) never arrive inside the
# VM unless written as auth.json — and models-store.json defines the routes,
# costs and capabilities for every model the user can /model to. Both files are
# copied as-is (no hostname rewriting; remote URLs work from the sandbox).
AGENT_HOME="${USERPROFILE:+$USERPROFILE/.pi/agent}"
[ -d "${AGENT_HOME:-/nonexistent}" ] || AGENT_HOME="$HOME/.pi/agent"
for CFG in auth.json models-store.json; do
  SRC="$AGENT_HOME/$CFG"
  [ -f "$SRC" ] || { echo "[skip] $SRC not found on host — built-in providers ($CFG) not synced"; continue; }
  # Base64-encode to avoid quoting issues with the JSON content in the sbx exec command
  B64=$(base64 -w0 < "$SRC" 2>/dev/null || base64 < "$SRC" 2>/dev/null || python3 -c "import base64,sys; print(base64.b64encode(open(sys.argv[1],'rb').read()).decode())" "$SRC" 2>/dev/null)
  if [ -z "$B64" ]; then echo "[warn] could not base64-encode $SRC — skipping $CFG"; continue; fi
  if "$SBX" exec "$NAME" -- bash -c "mkdir -p \"\$HOME/.pi/agent\" && printf '%s' '$B64' | base64 -d > \"\$HOME/.pi/agent/$CFG\" && chmod 600 \"\$HOME/.pi/agent/$CFG\"" >/dev/null 2>&1; then
    echo "[ok] $CFG synced to $NAME"
  fi
done

# Deny the kit's baked-in Anthropic hosts (deny outranks the kit's read-only
# allows; npmjs.org stays allowed for pi's package installs). Idempotent.
# (Capture-then-grep: under pipefail, `cmd | grep -q` can fail via SIGPIPE
# when grep exits early, flipping the condition on every run.)
POLICY_LS=$("$SBX" policy ls "$NAME" --wide 2>/dev/null || true)
if ! grep -q "deny.*api.anthropic.com" <<<"$POLICY_LS"; then
  "$SBX" policy deny network --protocol tcp --sandbox "$NAME" api.anthropic.com >/dev/null 2>&1
  "$SBX" policy deny network --protocol tcp --sandbox "$NAME" platform.claude.com >/dev/null 2>&1
fi

# Install this package from its mount (read-only extra, or the workspace
# itself when the folder is this repo). No-op if already installed.
PI_LIST=$("$SBX" exec "$NAME" -- pi list 2>/dev/null || true)
if grep -qF "$(basename "$REPO")" <<<"$PI_LIST"; then
  echo "[skip] $(basename "$REPO") already installed in $NAME"
else
  "$SBX" exec "$NAME" -- bash -c "cd '$REPO' && pi install ." && echo "[ok] $(basename "$REPO") installed in $NAME"
fi

# --- notification config for the container ----------------------------------
# done-notify reads $HOME/.pi/agent/notify.env inside the container. Env vars are not enough here:
# a container's environment is frozen at `sbx create`, so HUMBLE_PI_HA_* you set in your PowerShell
# profile afterwards — or on a host you did not create the sandbox from — simply never arrive, and
# the extension reports "remote: not configured". The file works for sandboxes that already exist
# and needs no recreation. Keys only are echoed; values (the token) never are.
NOTIFY_KEYS=(
  HUMBLE_PI_HA_URL HUMBLE_PI_HA_TOKEN HUMBLE_PI_HA_SERVICE HUMBLE_PI_HA_EXTRA
  HUMBLE_PI_NOTIFY HUMBLE_PI_NOTIFY_LOCAL HUMBLE_PI_NOTIFY_REMOTE
  HUMBLE_PI_NOTIFY_LONG_RUN_S HUMBLE_PI_NOTIFY_IDLE_S HUMBLE_PI_NOTIFY_WAIT_DELAY_S HUMBLE_PI_NOTIFY_MIN_RUN_S
  HUMBLE_PI_NOTIFY_TIMEOUT_MS
)
# Allow-list rather than a deny pattern: the value is interpolated into a shell command run inside
# the container, and getting this wrong would be an injection hole in a launcher script. Single
# quotes are the one character that would actually break out of the quoted argument, so they are not
# in the set. (An earlier version of this used `tr -d` and the set began with "-", which tr read as
# an option: the sanitiser failed open and every value passed. A regex in [[ ]] cannot fail open
# like that, and the regression test proves this specific value is rejected.)
SAFE_VALUE='^[A-Za-z0-9 ._:/@+(){}="-]+$'
SYNCED=()
SYNCED_KEYS=()
for key in "${NOTIFY_KEYS[@]}"; do
  val="${!key:-}"
  [ -z "$val" ] && continue
  if [[ ! "$val" =~ $SAFE_VALUE ]]; then
    echo "[warn] $key contains characters this script will not interpolate — skipped (set it inside the sandbox instead)"
    continue
  fi
  SYNCED+=("$key=$val")
  SYNCED_KEYS+=("$key")
done
if [ "${#SYNCED[@]}" -gt 0 ]; then
  WRITE='mkdir -p "$HOME/.pi/agent" && : > "$HOME/.pi/agent/notify.env"'
  for kv in "${SYNCED[@]}"; do WRITE+=" && printf '%s\n' '$kv' >> \"\$HOME/.pi/agent/notify.env\""; done
  WRITE+=' && chmod 600 "$HOME/.pi/agent/notify.env"'
  if "$SBX" exec "$NAME" -- bash -c "$WRITE" >/dev/null 2>&1; then
    echo "[ok] notify config synced to $NAME: ${SYNCED_KEYS[*]}"
  else
    echo "[warn] could not write ~/.pi/agent/notify.env in $NAME"
  fi
fi

# --- camera credentials for the container -----------------------------------
# /cam and the cam tool read ~/.pi/agent/cam.env, and a container's ~/.pi/agent is its own - it cannot
# see the host's cam.json, the host's cam.env, or the service YAML in ~/.pi/agent/cam/. So the host side
# resolves the credentials the same way the consumer does (CAM_USER/CAM_PASS in the environment, else
# ~/.pi/agent/cam.env, else api: username/password in the host's service config) and writes them into the
# container's own cam.env, where they survive `sbx create` freezing the environment - the same reason
# notify.env exists above. The host's camera service is reached over the bridge at
# host.docker.internal:1984, which is already the first built-in route, so nothing else needs configuring.
# Keys only are echoed; the password never is.
CAM_HOME="${CAM_STATE_DIR:-$HOME/.pi/agent}"
if [ -z "${CAM_USER:-}" ] && [ -f "$CAM_HOME/cam.env" ]; then
  CAM_USER=$(sed -n 's/^CAM_USER=//p' "$CAM_HOME/cam.env" | tail -1)
fi
if [ -z "${CAM_PASS:-}" ] && [ -f "$CAM_HOME/cam.env" ]; then
  CAM_PASS=$(sed -n 's/^CAM_PASS=//p' "$CAM_HOME/cam.env" | tail -1)
fi
if [ -z "${CAM_USER:-}" ] && [ -f "$CAM_HOME/cam/go2rtc.yaml" ]; then
  CAM_USER=$(sed -n "s/^[[:space:]]*username:[[:space:]]*'\(.*\)'.*/\1/p" "$CAM_HOME/cam/go2rtc.yaml" | head -1)
  CAM_PASS=$(sed -n "s/^[[:space:]]*password:[[:space:]]*'\(.*\)'.*/\1/p" "$CAM_HOME/cam/go2rtc.yaml" | head -1)
fi
CAM_KEYS=()
CAM_SYNCED=()
for key in CAM_USER CAM_PASS; do
  val="${!key:-}"
  [ -z "$val" ] && continue
  if [[ ! "$val" =~ $SAFE_VALUE ]]; then
    echo "[warn] $key contains characters this script will not interpolate - set it in ~/.pi/agent/cam.env inside $NAME instead"
    continue
  fi
  CAM_KEYS+=("$key")
  CAM_SYNCED+=("$key=$val")
done
if [ "${#CAM_SYNCED[@]}" -gt 0 ]; then
  WRITE='mkdir -p "$HOME/.pi/agent" && : > "$HOME/.pi/agent/cam.env"'
  for kv in "${CAM_SYNCED[@]}"; do WRITE+=" && printf '%s\n' '$kv' >> \"\$HOME/.pi/agent/cam.env\""; done
  WRITE+=' && chmod 600 "$HOME/.pi/agent/cam.env"'
  if "$SBX" exec "$NAME" -- bash -c "$WRITE" >/dev/null 2>&1; then
    echo "[ok] camera credentials synced to $NAME: ${CAM_KEYS[*]}"
  else
    echo "[warn] could not write ~/.pi/agent/cam.env in $NAME"
  fi
fi

# --- search backends for the container --------------------------------------
# web_search reads SEARXNG_URL / BRAVE_API_KEY / TAVILY_API_KEY from the environment, and reads
# ~/.pi/agent/search.env as a fallback — which is the only channel that works here, because a container's
# environment is frozen at `sbx create` (the same reason notify.env and cam.env exist above). A SearXNG
# container on the host is bound to loopback, so a loopback URL is rewritten to the bridge address the
# container can actually reach. Keys only are echoed; values never are.
SEARCH_KEYS=()
SEARCH_SYNCED=()
search_env_value() { # key → value from the host's environment, else the host's search.env
  local key="$1" val="${!1:-}"
  if [ -z "$val" ] && [ -f "$HOME/.pi/agent/search.env" ]; then
    val=$(sed -n "s/^[[:space:]]*$key[[:space:]]*=[[:space:]]*//p" "$HOME/.pi/agent/search.env" | tail -1)
  fi
  printf '%s' "$val"
}
for key in SEARXNG_URL BRAVE_API_KEY TAVILY_API_KEY; do
  val=$(search_env_value "$key")
  [ -z "$val" ] && continue
  if [[ ! "$val" =~ $SAFE_VALUE ]]; then
    echo "[warn] $key contains characters this script will not interpolate — set it in ~/.pi/agent/search.env inside $NAME instead"
    continue
  fi
  # 127.0.0.1 means "an instance on the host"; inside the container that address is the container itself.
  val="${val/http:\/\/127.0.0.1:/http://host.docker.internal:}"
  val="${val/http:\/\/localhost:/http://host.docker.internal:}"
  SEARCH_KEYS+=("$key")
  SEARCH_SYNCED+=("$key=$val")
done
if [ "${#SEARCH_SYNCED[@]}" -gt 0 ]; then
  WRITE='mkdir -p "$HOME/.pi/agent" && : > "$HOME/.pi/agent/search.env"'
  for kv in "${SEARCH_SYNCED[@]}"; do WRITE+=" && printf '%s\n' '$kv' >> \"\$HOME/.pi/agent/search.env\""; done
  WRITE+=' && chmod 600 "$HOME/.pi/agent/search.env"'
  if "$SBX" exec "$NAME" -- bash -c "$WRITE" >/dev/null 2>&1; then
    echo "[ok] search config synced to $NAME: ${SEARCH_KEYS[*]}"
  else
    echo "[warn] could not write ~/.pi/agent/search.env in $NAME"
  fi
fi

# remote-pi was removed from the global setup (backlog #15) — strip it from any
# sandbox that still carries it. Idempotent no-op on clean sandboxes; non-pi
# sandboxes simply fail the check and are skipped.
if grep -qF "remote-pi" <<<"$PI_LIST" || "$SBX" exec "$NAME" -- bash -c 'test -d "$HOME/.pi/remote"' 2>/dev/null; then
  "$SBX" exec "$NAME" -- bash -c \
    "pi remove npm:remote-pi >/dev/null 2>&1; rm -rf \"\$HOME/.pi/remote\" '$FOLDER/.pi/remote-pi'" \
    && echo "[ok] remote-pi stripped from $NAME"
fi

# NOTE: no "pi" after the "--" — the kit's entrypoint IS pi, and everything
# after "--" is appended to it. Passing "pi" again would make pi treat it as
# an initial prompt message (the model answers a stray "pi" on startup).
if [ -t 0 ] && [ -t 1 ]; then
  exec "$SBX" run --name "$NAME" -- $PI_ARGS
fi
echo
echo "Attach with:  sbx run --name $NAME -- $PI_ARGS"
echo "Remove with:  sbx rm $NAME"
