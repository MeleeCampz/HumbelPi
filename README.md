# HumbelPi

Personal [pi coding agent](https://github.com/badlogic/pi-mono) setup, distributed as a
[pi package](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/packages.md).
Everything here is **extensions** — the pi installation itself is never modified.

What you get:

- 🔒 **Guards** — a path sandbox and a git push guard gate risky operations with
  permission dialogs ([file access](#sandbox--file-access-outside-the-project),
  [push guard](#push-guard))
- 🔥 **Yolo mode** — silence the path sandbox; a machine-wide setting that sticks
  until you toggle it, on by default inside sandboxes ([yolo mode](#yolo-mode))
- 🌙 **Unattended mode** — `/away [instruction]` keeps the agent working while you're
  away, dialogs auto-reject ([unattended mode](#unattended-mode))
- 📋 **Planning mode** — plan first (in a plan file, or live in the TUI as a console plan),
  approve via dialog, then implement with progress
  reporting ([planning mode](#planning-mode))
- ✅ **Backlog** — a multi-select task checklist with plan-console / plan-file /
  implement / done actions ([backlog](#backlog))
- 🖱️ **Shift select** — standard shift+arrow text selection with clipboard copy in the
  input editor, where pi's shift keys are dead by default ([shift select](#shift-select))
- ✍️ **Spellcheck** — live typo highlighting while you type ([spellcheck](#spellcheck))
- 🔎 **Web search + fetch** — `web_search` across SearXNG/Brave/Tavily/DuckDuckGo and `web_fetch` for
  reading a page as text ([web search](#web-search))
- 💬 **ask_user** dialogs, 📈 **perf stats** in the footer
- 🎥 **Webcam** — a `cam` tool and a `camshot` command, so the agent can *look* when a claim about your body
  or the room has to be a fact, plus `/cam` as your own switch ([webcam](#webcam-cam-the-cam-tool-camshot))
- 🧠 **Compaction thinking** — `high` thinking stays on the work, while the summary
  auto-compaction asks for runs at `off`, so it fits its own token budget instead of failing
  ([compaction at high thinking](#compaction-at-high-thinking))

Two ways to run it: plainly on your machine (install below), or — recommended — inside
a real sandbox with one command: [Real sandbox (sbxpi)](#real-sandbox-docker-sandboxes-sbx).

## Getting started

```bash
# 1. pi itself (pristine, unmodified)
npm i -g @earendil-works/pi-coding-agent

# 2. this package
pi install git:github.com/MeleeCampz/HumbelPi
```

That's it — the extensions load into every pi session on this machine.

## ⚠️ The guards are not a real sandbox

The path sandbox in `guards.ts` is a **heuristic**. It scans bash commands token by
token and checks tool paths against the project root — it is a guardrail against
accidents, **not a security boundary**.

It can be bypassed, intentionally or not:

- shell variables and expansion (`$HOME`, `$(…)`, backticks), encoded or indirect
  commands, and anything that builds a path at runtime;
- creating a brand-new directory tree *outside* the project (nothing exists yet,
  so there is nothing to detect);
- any tool or code path that isn't inspected token-by-token.

**If you work with untrusted content, very capable models, or unattended runs —
run pi inside a proper sandbox:** a microVM (Docker Sandboxes, Firecracker & co.),
a VM, or at least strict OS-level user/permissions. The guards then become a
second layer of convenience on top of a real boundary, not the boundary itself.

Note: **a plain Docker container is NOT a real sandbox** — it only isolates via
namespaces and cgroups on the *shared host kernel*, so a kernel exploit can escape
it. MicroVMs (like Docker Sandboxes) give each sandbox its own kernel; that is what
makes them a real boundary.

This repo ships exactly that: [Real sandbox (Docker Sandboxes / sbx)](#real-sandbox-docker-sandboxes-sbx)
— one command, pi running in a microVM with HumbelPi installed inside.

## Real sandbox (Docker Sandboxes / sbx)

[The guards](#-the-guards-are-not-a-real-sandbox) are a guardrail. For a real
boundary, `tools/sbx-pi.sh` runs pi inside a
[Docker Sandboxes](https://docs.docker.com/ai/sandboxes/) **microVM** — one
command from any folder:

```bash
cd /path/to/any/project
sbxpi
```

`sbxpi` is a self-locating shim from the repo's `bin/` directory (setup in
[docs/sbxpi.md](docs/sbxpi.md)) that launches `tools/sbx-pi.sh`, which:

1. Creates a sandbox from Docker's official pi kit (`docker.io/sbx/pi-kit:latest`),
   with `HUMBLE_PI_YOLO=1` baked in so yolo mode is on by default inside (see
   [Yolo mode](#yolo-mode)) — or reuses the existing one for this folder (sandboxes
   are named `pi-<folder>`).
2. Mounts two things into the microVM: your current folder as a **read-write
   workspace**, and this repo **read-only**.
3. Wires your local model: copies **every locally hosted provider** from your
   host's `~/.pi/agent/models.json` into the sandbox (baseUrl host rewritten to
   `host.docker.internal`, port/path kept — e.g. `http://host.docker.internal:8890/v1`
   for the Strata light profile) and sets a default model, merged into
   `settings.json`, so installed packages and preferences survive
   re-provisioning. **Per-model `baseUrl` overrides are rewritten too** — one
   provider spanning two server ports (`SingleGPU` :8890, `DualGPU` :8889) only
   works in the VM if each model's own URL is rewritten, not just the provider's.
   The default is chosen by **parallel probing from inside the VM** (all
   candidates probed concurrently, reducing wait when a provider is off) and
   taking the first that answers (preference: `unsloth-studio`, then any provider
   named `strata*`, then file order) — a provider that is configured but not running
   used to become the default, and every message then failed.
   **Built-in providers (OpenRouter, Anthropic, OpenAI, Groq, ...) are also
   synced** — `~/.pi/agent/auth.json` (API keys) and
   `~/.pi/agent/models-store.json` (model catalog) are copied into the sandbox
   as-is, so `/model` works identically on host and sandbox.
   Sandboxes deliberately don't import user-level `~/.pi` config, so this step
   exists — and it means the sandbox holds a **snapshot**: edit the host
   `models.json`, then re-run `sbxpi` (it re-provisions) or the sandbox keeps
   the old providers.
4. Installs HumbelPi from the read-only mount — guards, backlog, `/away`, perf stats
   and friends run **inside** the VM, as a second layer on top of the real boundary.
5. Drops you into pi's TUI, already on your model — and **continues your last
   session** in that folder (`pi --continue`). With no prior session it simply
   starts fresh; `sbxpi --new` always starts a fresh one.

### Setup & day-to-day

Requirements in short: the standalone [`sbx` CLI](https://docs.docker.com/ai/sandboxes/install/)
(signed in — **no Docker Desktop needed**, sbx ships its own microVM runtime),
bash + Node.js, and `<this repo>\bin` on your PATH so `sbxpi` works in any
terminal on any OS.

Full one-time setup (per OS), the sandbox management commands (`sbx ls / run /
stop / rm / prune`) and sbxpi-specific notes/gotchas live in
[**docs/sbxpi.md**](docs/sbxpi.md) — for how Docker Sandboxes itself works, see
the [official docs](https://docs.docker.com/ai/sandboxes/).

## Sandbox — file access outside the project

![Sandbox file-access dialog](imgs/Guards_FileAccess.png)

- Any tool call touching a path **outside the project** is gated by this dialog before
  it runs.
- The dialog shows: tool name, target(s) with their current setting (`no grant` /
  `read-only — writes ask`), the project root, and a consequence note where relevant.
- Options depend on the request and existing grants:
  - read, no grant: `Allow once` · `Always allow here (saved)` · `No — block`
  - write, no grant: adds `Read-only here (writes still ask, saved)`
  - write into a read-only area: `Allow this write once` · `Upgrade to full access (saved)`
    · `Keep read-only — block this write`
- Saved options persist per machine in `~/.pi/agent/guard-state.json`; "Allow once" is
  one-shot; blocking aborts the tool call immediately.
- Honest limitation: bash commands are scanned *heuristically* for the paths they
  touch — the sandbox is a guardrail, not a hard boundary. See
  [⚠️ The guards are not a real sandbox](#-the-guards-are-not-a-real-sandbox) —
  for real isolation, use the [Docker Sandboxes setup above](#real-sandbox-docker-sandboxes-sbx).

## Push guard

![Git push guard](imgs/GitPushGuard.png)

- `git push` landing on a protected branch (`main` / `master`) is gated by this dialog;
  feature branches pass silently.
- Options: `Allow once` · `Always allow these branches (saved)` · `No — block`. Saved
  branches persist in `~/.pi/agent/guard-state.json`; manage them with
  `/guards allow-branch <name>` / `/guards revoke-branch <name>`.

## Yolo mode

![Yolo mode](imgs/YoloMode.png)

- 🔥 YOLO mode silences the path sandbox — tool calls no longer ask about paths
  outside the project. The **push guard stays active**. It is a **machine-wide setting**
  (unlike planning and unattended mode, which are per console): state lives in
  `~/.pi/agent/guard-state.json`, so a toggle sticks until you explicitly change it —
  across sessions, sandbox restarts, `/new` and `/resume`. It can no longer flip off
  by accident when pi starts a fresh session (#14).
- **Default ON in sandboxes**: yolo defaults on whenever a sandbox is detected —
  `HUMBLE_PI_YOLO=1` (baked into every `sbxpi` sandbox at create time), the
  `SANDBOX_NAME` env var docker-sandboxes sets, or `/run/sandbox` on disk. In a proper
  sandbox the container IS the isolation boundary, so the path guard would only add
  noise — and old sandboxes created before the env var existed are covered by the
  other two signals. Outside a sandbox the default is off, guards fully active.
  A `/guards yolo off` (or `on`) sets it explicitly and keeps winning; `/guards`
  status shows whether the active value is `(set)` or a `(default: …)`.
- The state is visible at all times in the window title (`🔥 YOLO — pi — <dir>`) and
  in the `/guards` status line, so you always know it's on.
- Toggle: `/guards yolo on | off`.

## Unattended mode

- For when you step away and want the agent to keep working: `/away [instruction]`
  turns unattended mode on and immediately hands your instruction to the agent as its
  next message. If a run is already active, the instruction **steers** that run —
  delivered before the agent's next LLM call so it can redirect immediately instead
  of finishing the old task first. Bare `/away` turns it off.
- While on, **every confirmation dialogue is auto-rejected instead of hanging**: the
  sandbox path dialog, the push guard, `ask_user`, and the `finish_plan` approval all
  decline automatically, and each rejection tells the model to pick the safest reasonable
  option and record it in a "Decisions made while unattended" section of its final report.
- Every user message also carries an `[UNATTENDED MODE]` frame so the model knows you are
  away and should not wait for input — when it runs out of safe work it ends its turn
  with a summary instead of blocking.
- **Per console**: unattended state lives in `~/.pi/agent/session-state/<session>.json`,
  so other pi consoles on the same machine are unaffected; resuming the same session
  keeps it, new sessions start clean. YOLO silencing still wins — ops yolo already
  silences never reach a dialog and keep passing silently.
- Visible in the window title (`🌙 AWAY — pi — <dir>`, combines with 🔥/📋), the footer
  marker, and the `/guards` status line.

## Planning mode

![Planning mode](imgs/Planning_Mode.png)

- Enter with `/plan on [task]` — one step: opens planning mode and hands the task
  over as the plan's starting point.
- **Per console**: plan state lives in `~/.pi/agent/session-state/<session>.json`, so
  other pi consoles on the same machine are unaffected; resuming a session keeps its
  plan, new sessions start clean.
- **Pause and exit** (`/plan pause`, `/plan resume`, `/plan exit` — or the matching rows
  in the finish_plan dialog): PAUSED keeps the plan (the pinned file, or the console plan
  document — the transition table is the same for both) in play (it is still the plan
  the mode was writing, and `/plan resume` or the backlog's "Plan these" returns to that
  same plan) but drops the write guard, so you can implement a fix and come back. A paused
  console behaves like a normal one, marked `[PLAN MODE PAUSED]` in the title, footer and
  `/guards` status, and every message you send carries a one-line reminder that planning
  mode is paused rather than gone — so the model cannot quietly forget it exists.
  `/plan exit` (same as the old `/plan off`) leaves planning mode for good: the pin is
  released and the guard returns to its normal state.
- While active, only the plan file is writable: `<project>/.pi/PLAN.md` (in the
  project, gitignored, next to the backlog — easy to access even when pi runs in a
  VM); reads and searches stay free.
- The finished plan is presented via the **finish_plan** dialog — "✅ Approve & implement"
  starts implementation immediately; "✏️ Keep planning" asks for a short refusal reason
  that is fed back to the agent. The reason box is **not** a dead end (#3): `esc` there puts
  you back on Approve / Keep planning with what you typed kept, so you can still approve;
  `ctrl+c` is the deliberate cancel. Same flow as `ask_user` (shared `extensions/lib/ask-loop.ts`).
  Below those two rows are **⏸️ Pause** and **⏏️ Exit**, so leaving planning mode — temporarily
  or for good — is answerable at exactly the moment you are deciding about the plan. A console plan
  adds a fifth row, **👀 Review the full plan first**, which opens the whole plan in the overlay
  editor before you decide — see "Two kinds of plan" below.
- Planning state also syncs into the window title, so it's visible at a glance.

### Two kinds of plan: a file, or the console itself

The screenshot above is **file mode** — the plan is a markdown document and the guard exists to
protect it. **Console plan mode** (`/plan tui [task]`) is the same mode with no file at all: the
plan is a structured document that lives in the session state, is rendered live above the editor,
and is edited by both sides without leaving the TUI.

- **Enter**: `/plan tui [task]` (or `/plan on` when the machine default is set to console mode).
  `/plan default tui|file` decides what a bare `/plan on` means; `/plan file [task]` is the file
  mode spelled out explicitly; `/plan wrap on|off|status` decides whether long rows are expanded.
  **`/plan status`** answers in human terms — the plan's title, `<N> rows: · open · · doing · · done`, the
  task, the Brief's size if it has one, any archived plan, and the state-file path — and **`/plan status
  raw`** is the command that prints the JSON as stored, for when you want to see the bytes. Which style a
  plan uses is decided once per plan, not per command:
  an existing plan keeps its style, so `/plan resume` on a paused console never resurrects a file.
- **The plan is a checklist, not prose**: steps (with stable `#ids` that survive adds, removals and
  reorders), plus decisions, constraints and open questions — because a plan that only says *what*
  to do loses the two things you actually want to review: *why* it was decided that way and *what
  is not allowed*. Steps carry a status (open / doing / done / dropped).
- **…and it can carry the document behind the checklist.** `plan_doc action=brief` writes a markdown
  **Brief**: the background, the approach, a comparison table, the API shape in a fenced block — the
  material that is too big for a one-line step and would otherwise be lost in chat scrollback. It is
  stored in the session state like the rest of the plan (capped at 20 000 characters), it travels with
  the approval (the implementation instruction quotes it, because it is the reasoning the steps rest
  on), and the model is told it exists on every planning message without the whole body being re-sent
  each time. **`/plan view` → `Tab` to Brief renders it with pi's own markdown renderer** — the same
  one that draws the assistant's messages, so a table gets real box-drawing borders, headings are
  headings, quotes and rules render, and a long paragraph wraps instead of running off the panel. There
  the cursor names a **line of the source** (`❯ line 4/13 · ⏎ edits: …`) and the body carries a **numbered
  gutter** (`❯  4│ ## Approach`) whose number *is* that source line, so your cursor and the model's
  `plan_doc action=brief` agree about which line you mean. Rows are not lines: `↑↓` move by line, **`g`/`G`
  jump to the first and last line, **`b`/`f` move one page** — a page being a screenful of *this* plan, the
  number of rows this terminal actually painted — clamped at both ends; `e`/`⏎` rewrites that line, `a` adds one, `D` deletes
  one **twice-armed** (the first `D` marks that line in the cursor row, the second deletes it, any other
  keystroke cancels it — a Brief line has no status to drop first, so it gets the same two-press protection
  a step has), and a checklist key like `x` or `[` answers "does not apply to the brief" instead of
  going dead. From your side: **`/plan brief <file>`** loads a markdown file you wrote yourself as the
  body, **`/plan brief`** opens the overlay directly on that section, **`/plan brief clear`** removes
  it, and `/plan status` reports what is in it. A plan without a brief looks exactly as it did before.
- **The model writes it with the `plan_doc` tool** (add / update / status / note / brief / reorder /
  remove / show …). Every result returns the current plan, so the model never reasons from a stale
  copy. In console mode the write guard blocks **every** write and every file-writing command —
  there is no exempt file, because there is no file to protect.
- **You edit it with `/plan view`**: an overlay editor over the live plan — ↑↓ move, **`g`/`G` jump to the
  first/last row, `b`/`f` move a page** (`PageUp`/`PageDown`/`Home`/`End`/`Ctrl+B`/`Ctrl+F` are deliberately
  *not* the keys here: measured against a real terminal, pi keeps those for the chat viewport and they never
  reach the overlay. `b`/`f` rather than `<`/`>` because an unshifted letter is the same glyph on every
  keyboard layout — `<`/`>` sit on the `<>|` key and are awkward on German ANSI — and they still work as
  aliases), `Tab` section
  (Steps → Brief → Decisions → Constraints → Open questions), `e`/⏎ edit a row, `a` add, `x` cycle
  status, `[` `]` reorder, `D` drop (and `D` again to remove — one stray keystroke never erases a row),
  `w` wraps or compacts long rows, `esc` closes. **The mouse wheel scrolls it too** — one row per notch,
  following the sign of the wheel event, exactly like pi's own lists (`SelectList`, `SettingsList`): the
  cursor moves to the row you wheel to and the window follows it, so scrolling and editing stay on the same
  row. While the pointer is over the panel the wheel is the panel's, so the chat transcript behind it does
  not move. A key that means nothing here says so, and the message
  names the keys that do. Every
  keystroke commits immediately as an operation against the session state, so the agent's `plan_doc`
  calls and your hand edits cannot overwrite each other; when the overlay closes, the model is told
  exactly which rows you changed.
- **Long steps wrap instead of being cut off** (`w` in the overlay, `/plan wrap on|off|status` for the
  panel). A step that runs past the terminal width is continued on the next row with a hanging indent,
  so the whole sentence is readable and its `#id` still lines up with its status marker. Wrapping is
  on by default in the overlay (you opened it to read) and off in the live panel, whose budget is at
  most a third of the terminal — `on` makes the panel wrap too, and wrapped rows are counted against
  the panel budget, so a long plan can never push the editor off screen.
- **A live panel above the editor** shows the plan and its progress while the mode is on, and it
  re-reads the state on every frame — the panel is a view of the plan, never a copy of it. It is
  **anchored where you are**: while planning it shows the newest steps (a plan the model has just
  appended to is visible, not buried under "↓ 12 more below"), and while implementing it shows the
  **active step** — the `◐` one, or the next step to be started, marked `▶ #7` in the header — so the
  checklist scrolls with the work instead of freezing at step 1. `↑ N more above` / `↓ N more below`
  say exactly what is off screen.
- **Approval is the same dialog as file mode** (approve / keep planning / pause / exit), reached via
  `finish_plan` or `/plan approve` — plus a fifth row here: **👀 Review the full plan first**, which
  opens the whole plan in the `/plan view` overlay (wrapped, pageable, every step and note) and puts
  you back on the four outcomes when you press `esc`, with the cursor back on Approve. Reviewing is
  not read-only: if you fix a step while you are there, that edit is committed like any other and is
  named in the implementation instruction when you then approve. Nothing but the exact Approve row
  starts implementation. **File mode has the same 👀 row** (#21) — it opens the pinned markdown in the
  overlay read-only and returns to the same list, so reading the whole plan never costs you the dialog.
  **The dialog always fits the terminal** (#1): pi's selector scrolls its option list but never its
  question, so the preview embedded in the question shrinks as the plan grows (then, on a very short
  terminal, the summary is clipped) and the five outcome rows — `👀` included — stay on screen. While the
  dialog is up the live panel is hidden (same reason `#15` hides it behind `/plan view`): the question
  already shows the plan, and the panel's rows are rows the dialog needs. `👀` is where the whole plan is
  read, wrapped and scrollable (keys, and the mouse wheel).
- Approving a console plan ends planning mode but keeps the plan **live while it is implemented**: the
  panel stays, each user message carries the remaining steps, and the model marks steps done as it goes
  — so a long implementation cannot drift off the checklist you approved. When the last step is
  settled the plan **dismisses itself**: the panel disappears, the `📋▶` title and footer markers drop,
  the `[PLAN IMPLEMENTING]` frame stops being sent, one "plan complete" notice is printed, and the
  console is just a console again. **While implementing, the working indicator names the step** (#21) —
  `implementing #7 (7/12) — …`, re-derived from the document so it cannot disagree with the panel — and
  the completion notice is a one-line **recap**: steps done/dropped plus how many files the run wrote.
  The document itself is not thrown away — `/plan view`,
  `/plan status` and `/plan export` still read the finished plan, so "what was I supposed to have
  done" is answerable after the fact.
- **A finished plan does not shadow the next one.** The moment you start planning again (`/plan tui`,
  `/plan on`, or the backlog's *Plan these (console plan)*), a checklist whose steps are all settled
  (`done` **or** `dropped`) and that is no longer being implemented is **retired**: it moves to its own
  slot in the session state and a FRESH empty document is bound to the new task, so the panel shows
  only the new plan and the model starts with no stale steps. **The archive is a history, and it lives
  on disk** (#23): each retired plan also lands as `.pi/plans/<date>-<slug>.md`, the session keeps the
  last 10, and `/plan view last [n]` / `/plan export last [n] [file]` walk back through them. Starting a
  fresh console plan while an archive exists **offers to bring it back** as the current plan (or start
  fresh) instead of silently discarding it. `/plan view last` opens the retired plan
  in the same overlay but **read-only** — same scrolling, same `w`, while `e`/`a`/`x`/`D`/`[`/`]`/`⏎`
  answer "an archived plan is read-only — `/plan export last [file]` saves it as markdown, `/plan view`
  edits the live one", and closing reports zero edits. `/plan export last [file]` writes it out
  (default `.pi/PLAN-archived.md`) **without binding anything** — console mode keeps no plan file, on
  purpose. `/plan status` names the archived plan and how to read it. A half-drafted plan is **never**
  retired: only a fresh start retires, so `/plan exit` then `/plan resume` gets the same document back
  whatever its step statuses say — pausing mid-implementation cannot lose work — and `plan_doc` with
  `action=reset` archives a finished plan rather than silently wiping it. One archive slot, not a
  history: the next retirement replaces it, so save anything you want to keep.
- `/plan view` also reads a plan from print/rpc mode (as plain text), `/plan view last` reads the
  archived plan from either mode, and `/plan export [file]` / `/plan import [file]` move a console plan
  to or from markdown — the Brief included (`## Brief`, which the importer reads back as the body rather
  than as a pile of steps) — so the two styles are not locked in: a file plan can be drafted as a file and
  finished as a checklist, or the other way around.

## Backlog

![Backlog checklist](imgs/Backlog.png)

- Bare `/backlog` opens the project's task list (`.pi/backlog.md`) as a multi-select
  checklist; `/backlog <idea>` appends a new item.
- Navigate with ↑↓ / `j` `k` (or the **mouse wheel**), toggle items with `x` or space, ⏎ confirms
  the selection, esc cancels. Long items expand inline with `e` or → (word-wrapped full text);
  several can be open at once. The wheel moves the cursor one row per notch — the same convention as
  pi's own lists and the `/plan view` overlay — so the checklist scrolls under the pointer instead of
  the chat behind it.
- After confirming, pick an action for the selected items: **two planning rows** —
  **📝 Plan these — console plan** (the live checklist in the TUI, edited with
  `/plan view`) and **📝 Plan these — plan file** (pinned `.pi/PLAN.md`) — then
  **implement**, **mark done**, or **delete**, plus bottom rows for clearing
  completed / all entries. The row decides the style only for a plan that does not
  exist yet: a plan already bound in this console (or paused with one) keeps its
  style whichever row you press, and the pick just resumes/continues it.
- Status markers per item: `[ ]` open, `[~]` in progress, `[x]` done (rendered dimmed).

## Shift select

`select-editor.ts` replaces pi's editor with a subclass that turns the input into a
normal text editor for selection: pi's shift+arrow keys are dead by default, this makes
them select text — and lets you copy it to the system clipboard. It composes with
spellcheck (it extends the spellchecking editor, so typo highlighting keeps working).
The same selection also works in the free-text dialogs (`ask_user`'s "Other" box and the
plan-feedback box), which used pi-tui's stock `Input` — see "In the dialogs" below.

- **Select:** hold `Shift` + `← → ↑ ↓ Home End` to extend the selection from the caret;
  `Ctrl+Shift+←/→` jumps by words. The selected range is drawn with a gray background
  and a `⬒ N` character-count indicator on the editor's bottom border.
- **Copy:** `Shift+Insert`, `Ctrl+Shift+C`, or plain `Ctrl+C` while a selection exists
  (without a selection `Ctrl+C` still does pi's normal thing — double-Ctrl+C to clear).
- **Select all:** `Ctrl+A`. Note this is repurposed from pi's stock "jump to line start";
  `/select off` restores the stock binding.
- **Editing with a selection:** standard semantics — typing, `Backspace` or `Delete`
  replaces the selected text (with two-step undo: first `Ctrl+Z` restores the deleted
  range, second restores everything). Plain arrows collapse to the edge in the pressed
  direction; any other key just clears the selection.
- Works on wrapped lines and with emoji/multi-byte input (grapheme-aware — the caret
  movement is pi's own engine; the extension only tracks the selection endpoints).
- Toggle: `/select on | off | status` — **on by default**, persisted in the guard state,
  re-applied automatically on every session start.

**In the dialogs** (`ask_user` "Other", finish_plan "what should change?") the same keys work,
from the same classification table (`extensions/lib/shift-moves.ts`) — one switch, both hosts,
so they cannot drift into different key semantics:

- **Why they were dead at all:** pi-tui's `Input` swallows `Shift+←` (`ESC[1;2D` — no binding
  matches and its control-character guard rejects the sequence), and with the kitty keyboard
  protocol the same key arrives as `ESC[8592;2u`, which pi-tui decodes as a **printable**
  character and INSERTS a literal `←` into your answer. `Ctrl+Shift+←` (`ESC[1;6D`) is not
  bound either — so word selection feeds the engine the ctrl-only form (`ESC[1;5D`, a word
  jump) and extends the selection itself. All of this is asserted against real pi-tui instances
  in `tools/test-dialog-select.ts`, section 1, rather than assumed.
- **Copy:** `Shift+Insert`, `Ctrl+Shift+C`, or `Ctrl+C` while something is selected. In a dialog
  `Ctrl+C` is also its cancel key, so the order is deliberate: it may only be spent on a copy
  when there is something to copy — with no selection it still cancels the question.
- **`⬒ N`** appears on the dialog's bottom border; `esc` still returns your draft, selection
  included.

## Spellcheck

`spellcheck.ts` replaces pi's editor with a subclass that highlights likely typos
**live, in place, while you type** — red + underlined, like a web form. No prompts,
no post-enter confirmation: the text is sent exactly as typed.

![Spellcheck highlighting](imgs/SpellCheck.png)

- Works **everywhere you type free text**: the main editor, slash-command arguments
  (e.g. `/backlog <idea>`, `/plan reject [reason]`) and the free-text dialogs — the
  `ask_user` “Other” answer and the plan-feedback input (“✏️ Keep planning”).
- Dictionary: `extensions/words-en.txt` (~370k words, bundled); personal additions go
  to `~/.pi/agent/spell-ignore.txt` (one word per line — names, identifiers, project terms).
- Skipped: slash command names, CamelCase / ALLCAPS tokens, words with digits or symbols,
  words ≤ 2 letters.
- Toggle: `/spellcheck on | off | status`.

## Ask user

![Ask user dialog](imgs/SampleQuestion.png)

- The `ask_user` tool lets the agent check in before making an important assumption:
  it presents a list of concrete options plus a free-text "Other" escape hatch. Your
  answer comes back as the tool result and the agent proceeds with exactly that. **A question longer
  than the terminal is clipped to fit** (#1) — pi's selector never scrolls the question, so an
  oversized one would push the options off the bottom; the clip is marked with `…`.
- Keys in the answer box: `enter` submits, **`esc` goes back to the option list** with what
  you typed kept as a draft (change your mind without losing anything, then pick a preset),
  `ctrl+c` cancels the question outright. In the option list itself `enter` picks and
  `esc`/`ctrl+c` dismiss. In non-TUI modes (rpc/print) type `!back` or `!cancel` instead.
- **Multi-line answers (#26):** `shift+enter` (or `ctrl+j`) inserts a line break — `enter` alone still
  submits. Pasted blocks keep their line breaks, and a draft you `esc` back to keeps them too, so a
  multi-paragraph answer no longer collapses into one line. `up`/`down` move between lines, `home`/`end`
  go to the start/end of the *current* line.
- **Read the plan without losing the question** (#47): when a plan is in play, the list carries a
  `📋 Read the current plan` row. It opens the plan in the read-only overlay — the same screen
  `/plan view` uses — and `esc` puts you back in front of the same question, draft intact. It is not an
  answer, so `enter` on it never picks anything; the row is absent when nothing is planned.
  Read-only is deliberate: an edit made from inside a dialog would never reach the model (the approval
  dialog's 👀 row *can* edit because a caller there reports the changes), so an editing key explains
  itself instead of looking broken.
- Loop + tests: `extensions/lib/ask-loop.ts` (pure) / `extensions/lib/ask-flow.ts` (ctx.ui
  wiring); regression test `tools/test-ask-flow.ts` (`npx tsx tools/test-ask-flow.ts`). The plan row is
  an *interlude* (`runAskLoop(host, opts, { interludes })`): a row that shows something and returns to the
  same list — the plan owner publishes it through `extensions/lib/plan-seam.ts`, and with no plan (or no
  guards extension) the row simply is not there.

## Web search

Two tools, registered in every project:

- **`web_search`** — titles, URLs and snippets. Backends are tried in order until one answers:
  `SEARXNG_URL` (your own SearXNG, JSON API, no key) → `BRAVE_API_KEY` → `TAVILY_API_KEY` →
  DuckDuckGo HTML (no key). `HUMBEL_PI_SEARCH_BACKENDS=brave,searxng,duckduckgo` reorders them.
- **`web_fetch`** — a URL in, readable text out: HTML converted to prose, redirects followed (max 5),
  non-text content types refused by name, body capped at 5 MB, 8 000 chars by default (`max_chars` up to
  50 000), JSON pretty-printed, pages cached for 30 minutes.

Honest failures are the point of the design:

- A backend that is rate-limited says so. DuckDuckGo answers a blocked client with **HTTP 202 and an
  anti-bot page** — a 2xx — and the old code reported that as *"No results for X"*. It now says
  `DuckDuckGo served its anti-bot challenge page (rate-limited)`.
- A key that is wrong is named in the output (`brave: Brave API 401 Unauthorized`) instead of silently
  falling through forever.
- Every backend has an 8 s deadline (`HUMBEL_PI_SEARCH_TIMEOUT_MS`, milliseconds) and one retry on 429/5xx
  that honours `Retry-After` (capped at 5 s); pi cancelling the call aborts the request in flight. A fully
  stalled chain says `search timed out (all backends, 8s each)`.
- Results are cached for 10 minutes, pages for 30.

Configuration lives in the environment, or in `~/.pi/agent/search.env` (`SEARXNG_URL=…`, `BRAVE_API_KEY=…`,
`TAVILY_API_KEY=…`, `HUMBEL_PI_SEARCH_BACKENDS=…`, `HUMBEL_PI_SEARCH_LANG=de`, `HUMBEL_PI_FETCH_TIMEOUT_MS=…`)
— the file is the only channel that reaches a **sandboxed** pi, whose environment is frozen at `sbx create`
time, and `tools/sbx-pi.sh` syncs it (rewriting a loopback `SEARXNG_URL` to `host.docker.internal`).

**Classic Google results, no key:** SearXNG's `google cse` engine is on by default and serves Google
Programmable Search results. `engines=google cse` restricts a search to it; note that SearXNG silently
ignores an engine name it does not know (the shortcut `goc` is not a name), so the tool reports when a filter
was not applied. Its plain `google` engine ships disabled and gets HTTP 403 when forced — leave it off.

Full setup and troubleshooting: [docs/web-search.md](docs/web-search.md). Tests are offline
(`npx tsx tools/test-web-search.ts`, `npx tsx tools/test-web-fetch.ts`).

## Performance stats

![Perf indicator](imgs/PerfIndicator.png)

- Per-LLM-call stats on the footer's model info line — no extra console lines.
- **TTFT**: request → first content delta; **gen tok/s**: output tokens / streaming
  time (live estimate while streaming); **prompt eval**: blended prefill speed, shown
  when possible.
- Measured client-side from pi's events — providers don't report server-side timing.

## Webcam (/cam, the cam tool, camshot)

One webcam, one go2rtc service on the Windows host, every project sharing it. The binary, the service config,
its logs and the snapshots all live in `~/.pi/agent/cam/` (`CAM_STATE_DIR` moves it) — **outside any repo**, so
no project's `git status` ever shows camera noise. The manual is [docs/cam.md](docs/cam.md); the traps are
written as comments in `extensions/cam.mjs`, in the function that would otherwise walk back into them.

- **`cam` (tool)** — the agent-side path: one live frame returned **as an image block**, so it can state what it
  actually sees instead of assuming. Parameters `src w h rotate cache force`; a skipped grab (cooldown) is not an
  error and gets no image. The text line and `details` carry `dims` — the size that ARRIVED, read off the JPEG —
  because a size asked for is not a size captured.
- **`screen` (tool)** — one screenshot of the Windows desktop (all monitors, via ffmpeg's gdigrab on the same
  go2rtc service), returned the same way. Shares the camera's cooldown: one look budget, whichever surface you
  look through. The `screen:` stream is config-only, so a host installed before this feature needs one
  `camhost -Cmd Install`. Params `w rotate cache force`.
- **`camshot` / `camprobe` (`bin/`)** — the bash-side path, and the one that makes the feature global: it works
  from **any** folder (`bin/` is on PATH inside every sandbox because this repo is mounted read-only there),
  prints the frame path, and the agent then `read`s it. `/cam` is a slash command *you* type, so it was never
  reachable from bash.
- **`/cam probe|list|grab|latest|watch|warm|set|help`** — your switch. `/cam grab` is you asking, so it is not
  throttled. `/cam watch on` takes **one frame per exchange you started** — armed by your typed message, fired
  when the agent settles, rate-limited by `watch_min` (default 3 s). It is deliberately not a stream: a grab
  loop armed on `message_end` re-armed itself and ate a whole session on 2026-11-28.
- **`/cam warm on`** — holds the producer open between looks, so a look costs ~50 ms instead of ~1.3 s. go2rtc
  exits the ffmpeg dshow producer ~20-25 s after the last consumer leaves, and `cache=` does not rescue a dead
  one, so warm holds a throwaway MJPEG consumer whose bytes are counted and thrown away. It cools off
  `warm_idle` seconds (default 120) after the **last** look and closes at `session_shutdown`; default OFF, and
  `warm_idle=0` is refused. `warm status` says what is being consumed, on which host.
- Config order: built-in defaults → `~/.pi/agent/cam.json` (the machine's camera) → `<project>/.pi/cam.json`
  (this project's) → `CAM_*` env. Credentials have their own order ending in the service's own YAML
  (`~/.pi/agent/cam/go2rtc.yaml`), and a password *derived* from a source is never copied into a project config.
- The host service is installed and run **outside any repo**: `camhost -Cmd Install|Start|Stop|Status|Capture|Devices|Probe|Doctor|Autostart|Autostop`
  (`bin/camhost.ps1` / `.cmd` / `camhost` → `tools/cam-host.ps1`). `-RepoDir <path>` migrates an older
  repo-based install, moving the binary, config, credentials and frames into the state home. Capture size is
  `-Resolution auto` (the default): it reads the device's own mode list (`-list_options true`) and takes the
  biggest mode it supports at `-Framerate` — compressed (MJPG) beats raw at any size, an unfamiliar format name
  counts as raw, capped by `-MaxResolution` (default `1920x1080`) — so FullHD is taken when the camera can do it
  and 720p when it cannot, and every frame the model is shown is reported with the size it actually arrived at.
  `-Cmd Capture` answers "what can this camera do, and what is this install capturing?" without changing anything.
- Behaviour skill: `skills/webcam-look/` — grab, look, state only what is in the frame, one frame per thing
  worth looking at.

Test: `node tools/test-cam.mjs` — 87 checks against a stub that gates non-loopback callers the way go2rtc does,
incl. a streaming `/api/stream.mjpeg` endpoint that counts how many warm holders are open, and frames served at
two different sizes so the reported size is measured rather than assumed. The host half has its own gate:
`pwsh -NoProfile -File tools/test-cam-host.ps1` — 38 checks of the resolution decisions against a stub ffmpeg,
no camera and no Windows needed (it runs in `mcr.microsoft.com/powershell` too).

## What's inside

```
extensions/
  guards.ts        sandbox + git-push guard, yolo mode, unattended mode (/away [instruction]),
                   planning mode (/plan on [task] file mode, /plan tui [task] console mode,
                   plan_doc tool, /plan view overlay editor, live plan panel, /plan view last for a
                   retired plan),
                   per-group permission dialogs, custom footer (perf stats), title sync
  backlog.ts       /backlog checklist: multi-select + actions (plan-console/plan-file/implement/done/delete/clear)
  perf-stats.ts    tok/s + TTFT measured client-side, shown in the footer
  working-task.ts  working_task tool — model sets/clears the current task in the working indicator
                   (pi keeps the text across runs, so it is cleared when a new prompt starts one — #1)
  select-editor.ts shift+arrow text selection + clipboard copy in the input (/select)
  spellcheck.ts    spelling checks for user messages (dictionary: extensions/words-en.txt)
  web-search.ts    web search tool
  ask-user.ts      structured ask_user dialog
  done-notify.ts   finish/waiting notifications: terminal toast + bell, Home Assistant push
                   when pi needs you and you are not at the machine (/notify)
  compaction-thinking.ts  thinking level for compaction summaries: the work keeps `high`, the
                   summarization call runs at `off` and the level is put back after
                   (HUMBEL_PI_COMPACT_THINKING, /compact-think [level|keep|status]) — this is the
                   fix for "auto-compaction fails when thinking is high" (see
                   "Compaction at high thinking")
  cam.js         /cam command + the `cam` tool + the shared camera helper: route probing, credentials,
                   snapshots, watch mode, cooldown. Also imported by bin/camshot.mjs and bin/camprobe.mjs,
                   which is why it exports the helper instead of registering only. See "Webcam" above.
  lib/             plain helper modules — excluded from extension auto-loading, register
                   nothing, and importable straight from the tests:
                   ask-loop.ts (answer/esc-back loop) · ask-flow.ts (ctx.ui wiring) ·
                   dialog-input.ts (the free-text answer box, with selection — pi-tui-only, so
                   keystroke tests can drive it; spellcheck.ts hands it the dictionary, the
                   submit-key label and the clipboard writer)
                   ansi-style.ts (ANSI-aware column styling + the shared selection color) ·
                   shift-moves.ts (the key classification both selection hosts share) ·
                   spell-words.ts (the typo rule) · plan-state.ts (planning-mode state
                   machine: on/paused/off, both plan styles, when a settled plan is retired to
                   planDocPrevious) · plan-file.ts ·
                   plan-doc.ts (the console plan: a pure step/note model — operations, renderers,
                   the windowed panel view with an active-step anchor and wrapped rows, the optional
                   markdown Brief, markdown import/export; no pi, no fs, no pi-tui, so it is testable
                   on its own) ·
                   plan-view.ts (the /plan overlay editor — pi-tui-only, driven by real keystrokes
                   in the tests; the brief section renders through pi-tui's own Markdown component)
                   · session-state.ts (state IO)
                   notify.ts (done-notify engine)
                   compact-think.ts (the level bookkeeping: target parsing and aliases, hold,
                   reconcile-after-pi-clamps, release rules incl. hands-off when the level moved
                   mid-summary, the failure notice, and the llama.cpp compat knobs as measured)
.githooks/pre-push   secret scan that runs on every push (this repo is public)
bin/
  sbxpi, .ps1, .cmd  PATH launcher shims — `sbxpi` in any terminal/OS
  camshot, .mjs, .cmd   one live frame from any folder (path printed; then `read` it) — the agent-side path
  camprobe, .mjs, .cmd  the camera diagnostic: routes, streams, producers, a test snapshot
  camhost, .ps1, .cmd   launcher shim for tools/cam-host.ps1 (the Windows host service controller)
docs/
  sbxpi.md           sbxpi setup (per OS), sandbox management, gotchas
  handoff-compaction-thinking.md  the compaction-thinking fix: proof, host-side steps, gotchas
  cam.md             the webcam manual: state home, config precedence, credentials, the sandbox path, the
                     faults already paid for  docs/go2rtc.example.yaml  reference service config
tools/
  sbx-pi.sh          one-command sandbox launcher — see "Real sandbox" above
  sbx-local-model.sh wires a sandbox's pi to the host's local model (mirrors the host's own
                     default model; probe order is the fallback)
  sbx-model-hygiene.sh  drops non-local (third-party API) providers from the host models.json,
                     stamps the chat-template thinking shape, re-points every sandbox at the
                     host's selection — run it on the host
  cam-host.ps1       the camera host installer/controller — writes ~/.pi/agent/cam/, owns the Windows
                     service (Install/Start/Stop/Status/Capture/Devices/Probe/Doctor/Autostart/Autostop), picks
                     the capture size off the device's own mode list, migrates a legacy repo-based install with
                     -RepoDir. Run on the Windows host, never in a container
  test-cam.mjs       /cam + cam tool contract test against a gated stub service — 87 checks, no camera,
                     no host service, no pi, and nothing it reads or writes touches a real config
  test-cam-host.ps1  the host half's gate — 38 checks of cam-host.ps1's resolution decisions against a stub
                     ffmpeg (range-shaped and per-size mode lists), offline on any PowerShell
  test-*.ts          regression tests — npx tsx tools/test-ask-flow.ts |
                     test-backlog-scroll.ts (needs pi's own node_modules on NODE_PATH) |
                     test-yolo.ts | test-secret-scan.ts | test-plan-state.ts |
                     test-plan-doc.ts (the console plan model, incl. the anchored window and wrapped
                     rows counted against the panel budget, and the brief: cap, render, export/import
                     round trip, which headings become the document and which stay the checklist) |
                     test-plan-view.ts (the overlay editor, driven by keystrokes, incl. the `w`
                     wrap/compact toggle, the Brief section's rendered markdown, its line editor, and
                     the two-press `D` that deletes a Brief line) |
                     test-dialog-fit.ts (the approval / ask_user question fit: a terminal-size × plan-size
                     matrix proving chrome + wrapped question + reserve never exceed the terminal, and
                     what gives way first) |
                     test-dialog-chrome.mts (renders pi's own ExtensionSelectorComponent and measures its
                     chrome, so a pi upgrade that changes DIALOG_FRAME_ROWS fails here — .mts because
                     pi-coding-agent is ESM-only) |
                     test-dialog-select.ts |
                     test-compaction-thinking.ts (57 checks — the hold/restore bookkeeping driven
                     through a fake pi that mirrors pi's real hook ordering: level lowered for the
                     summary and put back on success, on failure, on abort, and by the agent_end
                     net; pi's clamping of a level the model refuses; hands off when you move the
                     level mid-summary; no transcript churn when nothing had to change;
                     /compact-think)
  tsconfig.check.json typecheck scaffold — npx tsc -p tools/tsconfig.check.json --noEmit
                     (Windows: tools/mklink.bat first, to give node_modules the two pi packages)
```

## Development on a machine that uses this repo directly

Install with a local path instead of git — pi loads the extensions in place, so
editing a file here and restarting pi is the whole dev loop:

```bash
pi install ./path/to/HumbelPi
```

The `pre-push` hook (`.githooks/pre-push`, enabled per clone via
git config core.hooksPath .githooks) runs tools/secret-scan.js on every push:
API keys, non-placeholder apiKey values, PEM private keys, Bearer tokens,
user-specific paths. It aborts the push if anything looks private.

It scans **what a push can actually carry** — the index, plus untracked files that are not
gitignored (one `git add -A` away from being public) — rather than the whole working tree.
pi writes plan and session files under `.pi/` that legitimately contain your own
`C:\Users\…` paths and are never pushed, so a filesystem-wide scan aborted *every* push on a
false positive. Audit ignored files deliberately with `node tools/secret-scan.js --all`.
Regression test: `tools/test-secret-scan.ts`.

## Testing a keyboard interaction (press scenarios)

Unit tests call functions. Most of what this package does is a **key press changing state**, which a unit
test can only imitate. So there is a second layer: `.pi/press/driver.py` runs **real pi in a PTY** (60×140)
against a local **fake model server** whose scripted turns issue real tool calls (`ask_user`, `finish_plan`,
`plan_doc`, `bash`), with a probe extension dumping session state on demand (`/probe-state`) and a trace
file recording every event. Assertions read the terminal bytes and the stored state — not the extensions.

```bash
python3 .pi/press/driver.py            # every scenario
python3 .pi/press/driver.py n t        # just these two
```

Scenarios `a–d` ask_user (escape, draft, cancel, dismiss) · `e f r` finish_plan (approve, reject with
feedback, pause/resume/exit) · `g–j` working_task (lifecycle, steering safety) · `k l m o p` done-notify
(OSC 9, Home Assistant wire, presence heuristic) · `s` the whole console-plan arc through settlement and
retirement · `n` the Brief section in a live overlay · `t` the overlay's **step** keys and `/plan import`.

The harness lives under `.pi/`, which this repo gitignores: it is a dev tool on the machine that has it, not
something the package ships. Logs it writes (`raw-<name>.log`, `trace-<name>.jsonl`) are where a rendering
claim is checked — pi writes **rows**, so "is X visible at the same moment as Y?" is answered by splitting
those writes into frames, not by searching a buffer that holds every frame since launch.

### When you see something at the keyboard

`python3 .pi/press/driver.py repro` runs two **text files** instead of Python:
`.pi/press/repro/turns.json` (what the model called) and `.pi/press/repro/script.txt` (what you typed, plus
the assertions). A report becomes a pair of files anyone can run, and a run that disagrees prints the FAIL
with the screen it saw. How to write one: `.pi/press/REPRO.md`.

### Running the suite on Windows

- `tools/mklink.bat` first. It makes **two** junctions into `node_modules` — `pi-coding-agent` and `pi-tui` —
  pointing at your global npm install, which is how `npx tsc -p tools/tsconfig.check.json --noEmit` and the
  tests find pi's own packages. Making a junction needs developer mode enabled or an elevated prompt.
- Some tests need pi's internal modules resolvable: `NODE_PATH=<global npm>/node_modules/@earendil-works/pi-coding-agent/node_modules`.
- A few checks assert POSIX behaviour a Windows filesystem cannot express (a `600` mode, a filename
  containing a backslash). Those print `SKIP …` and keep going. A SKIP is a hole in coverage, not a pass —
  if you want those covered too, run that file under WSL.

## Notifications: "it's done" and "it needs me"

`done-notify.ts` adds `/notify status | services | on | off | test [text]` and fires two tiers:

```
local   every run end, and every time a dialog opens: OSC 9 → Windows Terminal raises a native
        toast, then BEL → tab + taskbar flash, plus a sound if your profile allows it
        (Windows Terminal settings.json: "bellNotification": "all"). They are just bytes on
        stdout, so they survive sbxpi too: the container's pi writes into the same WT window.
remote  one POST to Home Assistant's notify service, so the ping reaches your phone / dashboard
        / TTS / lights when you are not at this machine.
```

When the phone is buzzed — the whole point is not to buzz you for work you are watching. **Nothing
leaves the terminal until you have been silent for two full minutes.** A dialog (a guards approval, a
/plan question, an ask_user) escalates only after it has gone unanswered for
`HUMBLE_PI_NOTIFY_WAIT_DELAY_S` (45s) **and** nobody has typed for `HUMBLE_PI_NOTIFY_IDLE_S` (120s). A
finished run escalates only when it outlived `HUMBLE_PI_NOTIFY_LONG_RUN_S` (90s) under the same
no-typing condition. Both rules share the presence gate, so the presence gate also sets the earliest
possible push: a dialog that opens the moment you stop typing cannot reach the phone before +120s, no
matter how short the patience window is. Answer a dialog inside that window and it is a private event:
toast, bell, no phone call. That is the revision, not the original design — the first version pushed the
instant any dialog opened, which meant a buzz for every 20-second task while sitting right in front of
the screen.
pi enables terminal focus reporting (?1004h) but never tells extensions whether the window is focused,
so presence is measured by the last human-typed message — plus the last dialog you closed, because a
selection you made in a dialog never reaches an extension as an `input` event. Absence is also not
presence: in unattended mode (`/away`) dialogs are auto-rejected without ever opening, so nothing there
falsely claims you were at the keyboard. Said out loud rather than hidden in a flag: this is a proxy, not
a sensor.

Config lives in your PowerShell profile (`$PROFILE`), not in this repo:

```powershell
$env:HUMBLE_PI_HA_URL     = "http://homeassistant.local:8123"
$env:HUMBLE_PI_HA_TOKEN   = "…"   # HA long-lived token (profile → Security). Never committed.
$env:HUMBLE_PI_HA_SERVICE = "notify.mobile_app_<your_device>"   # exactly what /notify services prints first
$env:HUMBLE_PI_NOTIFY_LONG_RUN_S = "90"  # 0 disables the duration rule
$env:HUMBLE_PI_NOTIFY_IDLE_S     = "120" # 0 disables the presence heuristic (pushes immediately)
$env:HUMBLE_PI_NOTIFY_WAIT_DELAY_S = "45" # how long a dialog must go unanswered before it escalates
$env:HUMBLE_PI_NOTIFY_MIN_RUN_S  = "0"   # skip the toast for trivially short runs
$env:HUMBLE_PI_NOTIFY_LOCAL      = "osc9,bell"
$env:HUMBLE_PI_NOTIFY_REMOTE     = "1"   # 0 = terminal only
$env:HUMBLE_PI_HA_EXTRA          = '{"data":{"tag":"pi","group":"pi"}}'  # raw JSON merged in the payload
```

Those reach a **native** `pi`. They do not reach a sandbox: a container's environment is fixed at
`sbx create`, so `HUMBLE_PI_HA_*` you set in your profile afterwards — or on a host other than the
one the sandbox was created from — are not inside it, and the only thing you get is "not configured",
which reads like a broken extension rather than a frozen environment. So config may also come from a
file the extension reads itself:

```text
$HOME/.pi/agent/notify.env        # same KEY=value syntax, # comments, quotes allowed
$env:HUMBLE_PI_HA_ENV_FILE        # move it anywhere
```

Only `HUMBLE_PI_*` keys are read from it — a config file that could also set `PATH` would be a worse
bug than the one it fixes. Real environment variables always beat the file, so a one-off
`HUMBLE_PI_HA_SERVICE=… pi` still wins, and `/notify status` names the file it read and which keys
came from it. `tools/sbx-pi.sh` writes that file into the sandbox on every launch from whatever the
host has: every `HUMBLE_PI_*` key the extension reads (a test compares the two lists, because a key that is
read but not synced fails quietly — the sandbox just runs the default and looks configured), it echoes key
names only (never the token), and it refuses any value containing shell metacharacters, because those
values are interpolated into a command executed inside the container.

Leave `HUMBLE_PI_HA_SERVICE` unset and the target is `persistent_notification.create`: it exists on
every install, always accepts `{title, message}`, and never fails — but it lands in HA's own
notification tray and will never buzz a phone, and `/notify status` says so instead of letting you
assume otherwise. `notify.notify` is deliberately *not* the default: HA describes it as shorthand
for "the first notify thing I can find", it is integration-specific, and current versions can fail
it outright (core#111015). One more way to earn a 400: `persistent_notification.create` accepts only
`title`, `message`, `notification_id`, so do not send `HUMBLE_PI_HA_EXTRA` at it.

`/notify test` sends one of each and reports what happened; `/notify services` asks your HA which
services it actually accepts and prints the exact `HUMBLE_PI_HA_SERVICE` value to use — useful
because HA's failure codes are precise about what you got wrong:

```
401  token wrong or expired          404  that service does not exist
400  the service exists but {title, message} does not fit its schema
```

The call is `POST <HUMBLE_PI_HA_URL>/api/services/<domain>/<service>` — HA's REST route is
`domain.service` → `domain/service`, **not** a trailing `/notify` (that shape answers 404; it is
what my first version did, caught by probing a real instance). To check the
terminal half without pi running:

```powershell
Write-Host "$([char]27)]9;hello from pi$([char]7)"   # toast
Write-Host "$([char]7)"                              # bell (tab + taskbar flash)
```

Running pi in the sandbox: the container has to reach HA, so allow the HA host in the sandbox
network policy and pass the token as container env (`-e HUMBLE_PI_HA_TOKEN=…`) instead of putting
it in a file. A remote tier that cannot reach HA reports the failure in `/notify status` and
never blocks or fails a run. Tests: `tools/test-done-notify.ts` (59 checks — policy decisions,
terminal-safety of model-supplied text, the HA request shape, and a self-scan so its own fake token
can never be re-written as a literal) and press scenarios k/l/m (real pi in a PTY against a
HA-shaped fake that answers 404 off-route and 401 without a token: k proves the dialog ping and that
a finished run buzzes when the heuristic is off; l proves the same finished run stays off the phone
when you typed seconds ago; m proves `/notify services` reads the instance's real registry).

## Compaction at high thinking

At `thinking=high`, auto-compaction kept failing with

```
Summarization failed: generation hit the token cap and the summary is incomplete
```

and then tried again a few turns later, each attempt costing a full local generation. The
compaction logic is not what is broken — the **summary request's output budget** is. Four facts,
measured against the running servers and against pi 1.5.2's own request builder:

1. **pi summarizes at your level.** `createSummarizationOptions()` in
   `dist/core/compaction/compaction.js` sets `options.reasoning = thinkingLevel`: a session at
   `high` compacts at `high`.
2. **that request gets no budget of its own.** Its `max_tokens` comes from pi-ai's
   `clampMaxTokensToContext()` — `min(model.maxTokens, contextWindow − input − margin)` — and every
   model in `~/.pi/agent/models.json` here declares `maxTokens: 16384`.
3. **thinking is not sized to that ceiling.** pi-ai's `DEFAULT_THINKING_BUDGETS` put `high` at
   16384, i.e. the entire response, and `clampThinkingBudgetToAnswerRoom()` only trims a budget that
   would leave less than `MIN_ANSWER_TOKENS` (1024) for the answer. The effective split is 15360
   thinking / 1024 answer.
4. **a truncated summary is rejected.** `stopReason: "length"` with no summary text hits
   `getSummarizationFailure()`, which produces exactly the message above; no `CompactionEntry` is
   written and the next turn tries again.

One reasoning-inducing prompt against `:8890` with `max_tokens: 400`:

| request | finish_reason | thinking | answer |
|---|---|---|---|
| thinking on, no cap | `length` | 1001 chars | truncated |
| + top-level `thinking_budget_tokens: 128` | `stop` | 591 chars | 695 chars |
| + `chat_template_kwargs.thinking_budget: 128` | `length` | 1539 chars | **0 chars** |
| `chat_template_kwargs.enable_thinking: false` | `length`\* | 0 chars | 1283 chars |

\* that last `length` is only the 400-token ceiling on a long answer; at the 16384 ceiling pi really
sends, the same request finishes `stop`.

And the knob names differ per server, which is why both fixes below are needed:

| server | top-level `enable_thinking` | `chat_template_kwargs.enable_thinking` | a thinking budget field |
|---|---|---|---|
| `:8890` llama.cpp arm | **ignored** — it thinks even when pi asked for `off` | honoured | `thinking_budget_tokens` honoured; `chat_template_kwargs.thinking_budget` ignored |
| `:8888` unsloth studio | honoured (pi's `thinkingFormat: "qwen"`) | honoured | nothing is honoured → the level itself has to reach `off` |

### 1. The extension: summarize at `off`, keep `high` for the work

`extensions/compaction-thinking.ts` listens to `session_before_compact`, lowers the thinking level,
and puts it back on `session_compact` / `session_compact_failed` (that event covers failures and
aborts alike), with an `agent_end` net in case a compaction never settles. Pi awaits the hook
**before** it resolves the summarization request (`_runAutoCompaction` → the request auth reads
`this.thinkingLevel`), in the manual `/compact` path and in the automatic threshold/overflow paths,
so the level set inside the hook is the level the summary runs at. Pi's compaction machinery —
split-turn merge, file tracking, retry policy, overflow recovery — is untouched; only the thinking
level under it changes.

- Nothing is written when the level already matches the target. `setThinkingLevel` appends a
  transcript entry only on a real change, so a session already at `off` does not get an `off → off`
  pair per compaction.
- `pi.setThinkingLevel` is session-scoped (`options.persist` stays at its default): your global
  default level is never rewritten, and the footer just flickers `off` and back during a compaction.
- If the level moves while the summary runs — your keypress, or a model switch, which re-picks a
  level per model — the extension hands off. Yours wins.

```
HUMBEL_PI_COMPACT_THINKING=off      # default; minimal | low | medium | high | xhigh | max | keep
/compact-think                      # status: what is targeted, and what is in place mid-compaction
/compact-think low                  # set it for this session, no restart needed
/compact-think keep                 # leave the session level alone (extension effectively disabled)
```

### 2. `~/.pi/agent/models.json`: make the level mean something on the llama.cpp arm

`thinkingFormat: "qwen"` sends `{"enable_thinking": …}` at the top level, which `:8890` ignores — the
model thought whatever pi asked for. The llama.cpp-shaped compat is stamped onto that provider's
models:

```json
"compat": {
  "maxTokensField": "max_tokens",
  "thinkingFormat": "chat-template",
  "chatTemplateKwargs": { "enable_thinking": { "$var": "thinking.enabled" } },
  "thinkingTokenBudgetField": "thinking_budget_tokens"
}
```

Captured from pi's own request builder for that model: level `off` sends
`chat_template_kwargs: {"enable_thinking": false}`; level `high` sends `{"enable_thinking": true}`
plus `thinking_budget_tokens: <budget>`. The edited file was checked against pi's
`ModelsConfigSchema` (`dist/core/model-config.js`). `:8888` accepts the same shape (measured — its
server ignores `thinking_budget_tokens` but honours `chat_template_kwargs.enable_thinking`), so
`tools/sbx-model-hygiene.sh --stamp-compat` writes it into every local reasoning model rather than
only the llama.cpp ones.

> ⚠️ `tools/sbx-local-model.sh` regenerates the **sandbox's** `models.json` from the host file on
> every launch. A compat block added only to the sandbox copy is gone at the next launch — the same
> block has to be in the host's `%USERPROFILE%\.pi\agent\models.json` (or in whatever writes that
> file).

`tools/sbx-model-hygiene.sh` does that host-side pass in one command: it drops every non-local
(third-party API) provider from the host `models.json`, stamps this compat into every local reasoning
model, refuses to leave a dangling host default behind, and then re-points every sandbox at the host's
own selection. Look first, then apply:

```bash
tools/sbx-model-hygiene.sh --dry-run --stamp-compat
tools/sbx-model-hygiene.sh --stamp-compat
```

Full walkthrough, including what to do in a session started on the host:
[docs/handoff-compaction-thinking.md](docs/handoff-compaction-thinking.md).

### 3. `thinkingBudgets`: thinking sized to the model, not to pi's defaults

`high` at 16384 tokens *is* these models' whole response ceiling, so ordinary turns at `high` get
truncated too, not only summaries:

```json
"thinkingBudgets": { "minimal": 512, "low": 1536, "medium": 3072, "high": 6144 }
```

Honoured on `:8890` (`thinking_budget_tokens`), ignored on `:8888` — which is exactly why the summary
path goes to `off` rather than to a smaller budget: a level is the one knob both servers obey.

Tests: `tools/test-compaction-thinking.ts` (57 checks) drives the extension through a fake pi that
mirrors pi's real hook ordering, including the case where pi clamps a level the model refuses — the
level asked for is not the level held, and a restore that silently never happens is the bug that case
exists to catch.

## Remote access (SSH + a persistent shell)

The desk machine's SSH login lands in the user console and auto-attaches a native-Windows tmux session,
so a dropped connection (sleeping laptop, flaky mobile network) leaves the shell — and a running agent —
alive; reconnecting re-attaches. Full setup and the measured quirks: [docs/ssh-remote.md](docs/ssh-remote.md).

- `ssh box` → tmux session `main` (PowerShell). `pi-remote` starts or re-attaches the agent in session `pi`.
- Windows OpenSSH gives members of Administrators an **elevated** session and there is no de-elevation,
  so **never run `pi update` / `npm update -g` over SSH** — update from a local, non-elevated console.
- Phone (Terminus) works as-is because persistence is server-side: key auth and `xterm-256color`.

## Troubleshooting

- `pi list` — shows installed packages and where they resolve to.
- Auto-compaction failing with "generation hit the token cap and the summary is incomplete" is a
  thinking-budget problem, not a compaction bug: `/compact-think` ([compaction at high thinking](#compaction-at-high-thinking)).
- `/reload` — reload extensions/settings after manual edits.
- `pi update --extensions` — reconcile package installs (pulls new commits from a git source).
- Grants live in `~/.pi/agent/guard-state.json`. `/guards` shows the full status;
  individual grants are managed with `/guards allow-path|revoke-path|allow-ro-path|
  revoke-ro-path|allow-branch|revoke-branch`, and `/guards reset` clears everything
  and re-enables both guards.
