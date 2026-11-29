# Handoff: Global OpenRouter Setup for Pi

## Objective

Configure the host machine so every pi session (sandboxed or not) can use OpenRouter as a secondary provider, with easy shell helpers to launch it.

**Background:** A pi session inside the sandbox `pi-HumbelPi` verified the key and model work. This doc replicates that setup on the host so it persists across all sandbox recreations and local terminal sessions.

---

## What to do

### 1. Add the API key + shell helpers to the host shell config

Run **one** of the following on the **host** (outside any sandbox):

**If you use zsh (macOS default, most common):**

```bash
cat >> ~/.zshrc <<'SHELL_EOF'

# ── OpenRouter API key for pi external reference model ──
export OPENROUTER_API_KEY="sk-or-v1-<your-key-here>"

# ── pi quick-switch helpers ──
pi-ext()   { pi --provider openrouter --model "${PI_EXT_MODEL:-deepseek/deepseek-v4-flash}" "$@"; }
pi-kimi()  { pi --provider openrouter --model moonshotai/kimi-k2.6 "$@"; }
pi-glm()   { pi --provider openrouter --model z-ai/glm-5.3-flash "$@"; }
SHELL_EOF
```

**If you use bash:**

```bash
cat >> ~/.bashrc <<'SHELL_EOF'

export OPENROUTER_API_KEY="sk-or-v1-<your-key-here>"
pi-ext()   { pi --provider openrouter --model "${PI_EXT_MODEL:-deepseek/deepseek-v4-flash}" "$@"; }
pi-kimi()  { pi --provider openrouter --model moonshotai/kimi-k2.6 "$@"; }
pi-glm()   { pi --provider openrouter --model z-ai/glm-5.3-flash "$@"; }
SHELL_EOF
```

**If you use a different shell** — same idea, add those 4 lines to whatever your init file is.

### 2. Reload your shell

```bash
source ~/.zshrc   # or ~/.bashrc etc.
```

---

## Verification

Run each of these on the host:

```bash
# Quick ping — should print "CONFIRMED" or similar
pi-ext -p --no-tools "Reply with only the word CONFIRMED"

# Also test the other two
pi-kimi -p --no-tools "Reply with only CONFIRMED"
pi-glm  -p --no-tools "Reply with only CONFIRMED"
```

All three should return `CONFIRMED` (or very similar).

---

## How to use

| Command | What it does |
|---|---|
| `pi-ext` | Launches pi with **DeepSeek v4-flash** ($0.01/$0.45 per M tokens) |
| `pi-kimi` | Launches pi with **Moonshot Kimi K2.6** (~$0.39/$1.64 per M) — better quality option |
| `pi-glm` | Launches pi with **GLM-5.3-flash** ($0.04/$0.08 per M) — cheapest output |

Override the model without changing the alias:
```bash
PI_EXT_MODEL=moonshotai/kimi-k2.6 pi-ext
```

Inside a running pi session, you can also `/model` and pick any model under **OpenRouter** to hot-swap.

---

## Files affected (summary)

| File | Change |
|---|---|
| `~/.zshrc` or `~/.bashrc` | +4 lines: env var + 3 shell functions |
| `~/.pi/` | Unchanged — local strata config remains the default provider |

---

## Troubleshooting

- **`pi: command not found`** → pi isn't installed on the host. Run `npm install -g @earendil-works/pi-coding-agent` first.
- **`401 Unauthorized`** → the API key string may have been corrupted when pasted. It's 64 hex chars after `sk-or-v1-`. Re-paste from this doc.
- **Key leaks to git** → the API key is in your shell config file, not in the repo. Make sure you don't commit `~/.zshrc`. If you use a dotfiles repo, put the key in a separate file and source it from `.zshrc`.