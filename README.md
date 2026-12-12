# tidepost-relay-maze

[![License: MIT](https://img.shields.io/github/license/lotus8777/tidepost-relay-maze)](LICENSE)
[![Last commit](https://img.shields.io/github/last-commit/lotus8777/tidepost-relay-maze)](https://github.com/lotus8777/tidepost-relay-maze/commits)
[![Repo size](https://img.shields.io/github/repo-size/lotus8777/tidepost-relay-maze)](https://github.com/lotus8777/tidepost-relay-maze)

**Tidepost Relay** — a bright sea-chart maze for the desktop browser. You are the owl postmaster of five harbours. The whole chart is always on screen: collect **3 stamps**, watch the red **EXIT** gate swing open, and fly for it — while tide gates open and close on a timer, patrol crabs send you back to the last mailbox, and paired buoys spit you across the harbour. Your ink route and the filling minimap chart everywhere you have been.

## How to play

- **Arrows / WASD** move, **Shift** sprints, **click or tap** a corridor to auto-walk there (on-screen pad works too).
- **Space** plants a signpost, **P** pauses, **M** mutes, **R** restarts the harbour, **H** shows help.
- 5 harbours, each adding a new idea: bigger charts, tide gates, crabs, buoy teleports, more checkpoints.
- Scoring: stamps 300, gold shells 150, mailbox checkpoints 50, plus delivery, par-time and map-completion bonuses. A crab catch costs +8 seconds and a trip back to the mailbox.
- Sound is synthesised with WebAudio; the game is fully offline — no network, no assets, every sprite drawn in code. Keyboard focus, an aria-live status line, reduced-motion support, and icon-plus-colour coding throughout.

## Run it

```sh
node serve.ts
# then open http://localhost:8080
```

Requires Node 22+. No install, no build step. Deterministic screenshot states live at `?shot=cover|start|deep|win&seed=7` (see `shots.json`); `MAKEFUN_OUTPUT_DIR=out node main.ts` builds the make.fun dossier into `out/`.

## Layout

- `game/` — the static game (`index.html`, `src/main.js`, `src/style.css`)
- `screenshots/` — real 1280×720 captures of the shot states above
- `main.ts` / `serve.ts` — dossier builder and local static server
- `vendor/makefun-game.ts` — make.fun's dossier library, copied unmodified

Built for [make.fun](https://make.fun) — referral code: `gvm444ds`
