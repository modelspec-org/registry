import {appendFileSync} from 'node:fs';
import {dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {verifyProjectionAuthority} from './lib/authority.mjs';
try {
  if (process.argv.length !== 2) throw new Error('authority checker takes policy/base pins only from checked-in policy and AUTHORITY_BASE_COMMIT');
  const {policy} = verifyProjectionAuthority(dirname(dirname(fileURLToPath(import.meta.url))));
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `mode=${policy.mode}\n`);
  console.log(`ok: authority policy ${policy.mode}`);
} catch (error) { console.error(`error: ${error.message}`); process.exitCode = 1; }
