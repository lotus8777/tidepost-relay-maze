// Tidepost Relay — entry builder.
// Copies game/ and screenshots/ into the output directory and writes
// dossier.json with the vendored make.fun library, byte for byte as the
// scorer will recompute it.
//
//   mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts
//
// Outside the grader's container, MAKEFUN_OUTPUT_DIR stands in for /output.
import { cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier } from './vendor/makefun-game.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const out = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// The bounty's caps: only text_max_bytes shapes the dossier bytes; the
// others refuse an entry that is over them.
const caps = {
  text_max_bytes: 163840,
  screenshots: { max: 4, max_bytes: 262144 },
  game_max_files: 993,
  game_max_bytes: 50331648,
  game_path_max_bytes: 1000,
};

for (const dir of ['game', 'screenshots']) {
  const src = join(here, dir);
  if (!existsSync(src)) {
    console.error(`main.ts: missing ${dir}/ next to main.ts`);
    process.exit(1);
  }
  mkdirSync(join(out, dir), { recursive: true });
  cpSync(src, join(out, dir), { recursive: true });
}

try {
  writeFileSync(join(out, 'dossier.json'), buildDossier(out, caps));
  console.log(`dossier.json written to ${join(out, 'dossier.json')}`);
} catch (err) {
  console.error(`main.ts: no dossier.json written: buildDossier refuses this entry (${err instanceof Error ? err.message : String(err)})`);
  process.exit(1);
}
