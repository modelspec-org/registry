// Writes index.json from the records and the model files they pin (CC0-1.0).
// CI fails when the committed index.json differs from what this writes. A
// model that fails its checks is never written to the index: the problems are
// printed and nothing is written.
//
//   node scripts/build-index.mjs
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildIndex, loadModels } from './lib/registry.mjs';
import {readAuthorityPolicy, writeProjectionIndex} from './lib/authority.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
try {
  if (readAuthorityPolicy(root).mode === 'projection-only') {
    const count = writeProjectionIndex(root);
    console.log(`wrote index.json from the pinned shared compatibility projection (${count} models)`);
    process.exit(0);
  }
} catch (error) { console.error(`error: ${error.message}`); process.exit(1); }
let loaded;
try { loaded = loadModels({ root }); } catch (error) { console.error(`error: ${error.message}`); process.exit(1); }
const { problems, entries } = loaded;
if (problems.length > 0) {
  for (const problem of problems) console.error(`error: ${problem}`);
  console.error('index.json not written: fix the problems above (npm run check lists them)');
  process.exit(1);
}
writeFileSync(join(root, 'index.json'), buildIndex(entries));
console.log(`wrote index.json (${entries.length} model${entries.length === 1 ? '' : 's'})`);
