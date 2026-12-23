// Sandbox entrypoint for predicted-stocks-week-01 (Node 22, no network,
// no secrets): publish the bind receipt exactly as committed so the house
// can read the bound agent's signed window snapshot. The live bot in
// node/bot.mjs runs on the entrant's own machine, never in this sandbox.
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const source = join(here, 'PREDICTED.json');
const target = '/output/PREDICTED.json';

mkdirSync('/output', { recursive: true });
copyFileSync(source, target);
console.log('PREDICTED.json copied to /output/PREDICTED.json');
