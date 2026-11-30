# Hyperlink crash repro (tmux 3.6a-win32.7)

`link2.mjs` is the payload: 5000 OSC-8 hyperlinks (BEL-terminated).
`md2.py` / `trunc.py` parse `%LOCALAPPDATA%\CrashDumps\tmux.exe.*.dmp` and print the fault
site, registers, stack return addresses, and the truncated-pointer proof.

Run (isolated socket, nothing of yours is touched):

```
tmux -S repro2 new-session -d -s repro
# from a real terminal pane:  tmux -S repro2 new-session -A -s repro     (an attached client)
# inside that session, a NEW window:
tmux -S repro2 new-window -t repro
tmux -S repro2 send-keys -t repro:1 'node C:\Repos\GitHub_Me\HumbelPi\tools\repro\link2.mjs' Enter
```

Crash within seconds: `c0000005` at `tmux.exe+0x9a068`, WER bucket `e0e9646d37655da58ba806256eb6890e`.
Mitigated run (set `set -ga terminal-overrides ',*:Hls@'` on the server **before** the client
attaches) survives. Full write-up: `docs/tmux-crash.md`.
