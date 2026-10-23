// Prepares a local receipt/bundle; never activates policy or writes either input.
import {prepareAuthority} from './lib/authority.mjs';
const names = new Map([['--legacy-root','legacyRoot'],['--legacy-commit','legacyCommit'],['--shared-root','sharedRoot'],['--shared-commit','sharedCommit'],['--catalog-root','catalogRoot'],['--output','output'],['--previous-receipt','previousReceipt'],['--previous-receipt-sha256','previousReceiptSHA256']]);
const options = {};
try {
  for (let i = 2; i < process.argv.length; i++) {
    const arg = process.argv[i];
    if (arg === '--allow-working-tree') { options.allowWorkingTree = true; continue; }
    if (!names.has(arg) || !process.argv[i + 1] || process.argv[i + 1].startsWith('--') || names.get(arg) in options) throw new Error(`unknown, duplicate or incomplete argument ${arg}`);
    options[names.get(arg)] = process.argv[++i];
  }
  for (const name of ['legacyRoot','legacyCommit','sharedRoot','sharedCommit','output']) if (!options[name]) throw new Error(`missing explicit ${name}`);
  const result = prepareAuthority(options);
  console.log(JSON.stringify({output: result.output, activation_eligible: result.receipt.activation_eligible, imported_models: result.receipt.imported_models.length, retained_revisions: result.receipt.retained_revision_ids.length, policy_activated: false}));
} catch (error) { console.error(`error: ${error.message}`); process.exitCode = 1; }
