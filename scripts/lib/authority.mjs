// Local, data-only authority fence. No remote acquisition or publisher code.
import {createHash, randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {basename, dirname, join, relative, resolve, sep} from 'node:path';
import {parseDocument} from 'yaml';
import {gitEnv, safeGitConfig} from './git.mjs';

const SHA40 = /^[0-9a-f]{40}$/, SHA64 = /^[0-9a-f]{64}$/;
const LEGACY = 'https://github.com/modelspec-org/registry';
const SHARED = 'https://github.com/meaninggraph/registry';
const POLICY = 'modelspec-registry-authority/v1';
const FREEZE = 'meaninggraph-authority-freeze/v1';
const SCOPES = ['models', 'maintainers', '.ingitdb'];
const safePath = path => typeof path === 'string' && path.length > 0 && !path.startsWith('/') && !path.includes('\\') && !/[\x00-\x1f]/.test(path) && path.split('/').every(part => part && part !== '.' && part !== '..');
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const stableJSON = value => Array.isArray(value) ? `[${value.map(stableJSON).join(',')}]`
  : value && typeof value === 'object' && !JSON.isRawJSON?.(value) ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJSON(value[key])}`).join(',')}}`
  : JSON.stringify(value);
const canonicalAddress = address => { const p = address.split('/'); p[3] = p[3]?.toLowerCase(); p[4] = p[4]?.toLowerCase(); return p.join('/'); };
const revisionID = (kind, address, commit) => sha256(JSON.stringify(['meaninggraph-revision/v1', kind, canonicalAddress(address), commit]));
const repository = value => /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value ?? '') && value.split('/').every(part => part !== '.' && part !== '..');
const artifactPath = sha => `artifacts/sha256/${sha.slice(0, 2)}/${sha}`;
const same = (a, b) => stableJSON(a) === stableJSON(b);
const json = (bytes, label) => {
  try { return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes), (key, value, context) => typeof value === 'number' ? JSON.rawJSON(context.source) : value); }
  catch (error) { throw new Error(`${label}: invalid JSON: ${error.message}`); }
};
const metadataJSON = (bytes, label) => JSON.parse(JSON.stringify(json(bytes, label)));
function yaml(bytes, label) {
  const doc = parseDocument(new TextDecoder('utf-8', {fatal: true}).decode(bytes), {prettyErrors: false});
  if (doc.errors.length) throw new Error(`${label}: invalid YAML`);
  return doc.toJS({maxAliasCount: 100});
}
function localRoot(path) {
  const root = resolve(path);
  const stat = lstatSync(root);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`unsafe local root ${path}`);
  return realpathSync(root);
}
export function readLocal(root, path) {
  if (!safePath(path)) throw new Error(`unsafe local retained path ${path}`);
  let current = root;
  for (const [index, part] of path.split('/').entries()) {
    current = join(current, part);
    const stat = lstatSync(current);
    if (stat.isSymbolicLink() || (index === path.split('/').length - 1 ? !stat.isFile() : !stat.isDirectory())) throw new Error(`not a regular local retained path ${path}`);
    if (stat.isFile() && stat.size > 64 * 1024 * 1024) throw new Error(`retained file exceeds 64 MiB: ${path}`);
  }
  return readFileSync(current);
}
const localGit = (root, args) => execFileSync('git', [...safeGitConfig, '--literal-pathspecs', '-C', root, ...args], {env: gitEnv(), stdio: 'pipe', maxBuffer: 128 * 1024 * 1024});
function fullCommit(root, commit) {
  if (!SHA40.test(commit ?? '') || localGit(root, ['rev-parse', '--verify', '--end-of-options', `${commit}^{commit}`]).toString().trim() !== commit) throw new Error('expected an exact local full commit SHA');
  return commit;
}
function committedFiles(root, commit, scopes) {
  fullCommit(root, commit);
  return localGit(root, ['ls-tree', '-r', '-z', '--end-of-options', commit, '--', ...scopes]).toString().split('\0').filter(Boolean).map(line => {
    const tab = line.indexOf('\t'), [mode, type, object] = line.slice(0, tab).split(' '), path = line.slice(tab + 1);
    if (!safePath(path) || type !== 'blob' || !['100644', '100755'].includes(mode) || !SHA40.test(object)) throw new Error(`not a committed regular input: ${path}`);
    const bytes = localGit(root, ['cat-file', 'blob', object]);
    return {path, mode, sha256: sha256(bytes), bytes};
  }).sort((a, b) => a.path.localeCompare(b.path));
}
function workingFiles(root, scopes) {
  const files = [];
  const visit = path => {
    let stat;
    try { stat = lstatSync(join(root, path)); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (stat.isSymbolicLink()) throw new Error(`symlink in frozen inputs ${path}`);
    if (stat.isDirectory()) for (const child of readdirSync(join(root, path)).sort()) visit(`${path}/${child}`);
    else if (stat.isFile()) files.push({path, mode: stat.mode & 0o111 ? '100755' : '100644', sha256: sha256(readLocal(root, path))});
    else throw new Error(`not a regular frozen input ${path}`);
  };
  scopes.forEach(visit);
  return files.sort((a, b) => a.path.localeCompare(b.path));
}
const signatures = files => files.map(({path, mode, sha256}) => ({path, mode, sha256}));
function frozenInputs(root, commit) {
  const committed = committedFiles(root, commit, SCOPES);
  if (!same(signatures(committed), workingFiles(root, SCOPES))) throw new Error('legacy records, schemas or maintainers changed after the frozen source commit; reimport and reconcile');
  return committed;
}
function policyShape(policy) {
  if (policy?.format !== POLICY || !['legacy-authoritative', 'projection-only'].includes(policy.mode)) throw new Error('unknown legacy authority policy');
  return policy;
}
export function readAuthorityPolicy(root, {baseCommit = process.env.AUTHORITY_BASE_COMMIT || ''} = {}) {
  // Local writers must honor a committed fence even without CI's event base.
  // Plain data-only fixture directories have no committed policy to anchor to.
  if(!baseCommit){
    try {baseCommit=localGit(root,['rev-parse','--verify','HEAD']).toString().trim();}
    catch(error){
      if(existsSync(join(root,'.git'))){
        // An initialized, unborn branch has no committed policy. Other Git
        // failures (including a present but corrupt HEAD object) stay fatal.
        const branch=localGit(root,['symbolic-ref','-q','HEAD']).toString().trim();
        if(!branch.startsWith('refs/heads/'))throw error;
        try {localGit(root,['show-ref','--verify','--quiet',branch]);throw error;}
        catch(refError){if(refError.status!==1)throw refError;}
      }
    }
  }
  const path = 'authority-policy.json';
  const policy = existsSync(join(root, path)) ? policyShape(metadataJSON(readLocal(root, path), path)) : {format: POLICY, mode: 'legacy-authoritative'};
  if (baseCommit && baseCommit !== '0'.repeat(40)) {
    fullCommit(root, baseCommit);
    const priorFiles = committedFiles(root, baseCommit, [path]);
    const prior = priorFiles.length ? policyShape(metadataJSON(priorFiles[0].bytes, 'base authority policy')) : {format: POLICY, mode: 'legacy-authoritative'};
    if (prior.mode === 'projection-only' && !same(prior, policy)) {
      if (policy.mode !== 'projection-only' || !same(policy.legacy, prior.legacy)) throw new Error('projection-only authority policy cannot be removed, downgraded or change the frozen legacy identity');
      const oldProof = committedFiles(root, baseCommit, [prior.freeze_receipt?.path]);
      const nextBytes = readLocal(root, policy.freeze_receipt?.path);
      if (oldProof.length !== 1 || sha256(oldProof[0].bytes) !== prior.freeze_receipt.sha256 || sha256(nextBytes) !== policy.freeze_receipt?.sha256) throw new Error('forward projection receipt digest mismatch');
      const oldReceipt = metadataJSON(oldProof[0].bytes, 'previous committed freeze receipt'), next = metadataJSON(nextBytes, 'forward freeze receipt');
      if (next.previous_receipt_sha256 !== prior.freeze_receipt.sha256 || !Array.isArray(next.retained_receipts)) throw new Error('forward projection requires the prior receipt chain');
      for (const previous of oldReceipt.retained_receipts ?? []) if (!next.retained_receipts.some(row => same(row, previous))) throw new Error('forward projection loses or mutates retained native history');
    }
  }
  return policy;
}
export function assertLegacyWriter(root) {
  if (readAuthorityPolicy(root).mode === 'projection-only') throw new Error('legacy writer is frozen; only the pinned shared-registry compatibility projection may write index.json');
}
function indexDocument(bytes, label) {
  const index = metadataJSON(bytes, label);
  if (index?.format !== 'modelspec-registry/draft-1' || !Array.isArray(index.models) || index.checksum !== `sha256:${sha256(JSON.stringify(index.models))}`) throw new Error(`invalid legacy projection/checksum: ${label}`);
  const names = new Set(), identities = new Set();
  for (const m of index.models) {
    if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(m?.id ?? '') || !SHA40.test(m.commit ?? '') || typeof m.address !== 'string' || !repository(m.repository) || names.has(m.id) || identities.has(canonicalAddress(m.address))) throw new Error(`duplicate/invalid legacy projection identity: ${label}`);
    names.add(m.id); identities.add(canonicalAddress(m.address));
  }
  return index;
}
export function verifyProjectionAuthority(root, options = {}) {
  const policy = readAuthorityPolicy(root, options);
  if (policy.mode !== 'projection-only') return {policy};
  const l = policy.legacy, p = policy.producer, proof = policy.freeze_receipt, projection = policy.projection;
  if (l?.repository !== LEGACY || p?.repository !== SHARED || !SHA40.test(l.final_commit ?? '') || !SHA40.test(p.commit ?? '') || ![l.frozen_inputs_sha256, l.index_sha256, p.catalog_sha256, p.projection_sha256, proof?.sha256, projection?.sha256].every(x => SHA64.test(x ?? '')) || proof.path !== `authority/receipts/${proof.sha256}.json` || projection.path !== `authority/projections/${projection.sha256}.json` || projection.sha256 !== p.projection_sha256) throw new Error('incomplete projection-only authority pins');
  const receiptBytes = readLocal(root, proof.path);
  if (sha256(receiptBytes) !== proof.sha256) throw new Error('freeze receipt digest mismatch');
  const receipt = metadataJSON(receiptBytes, proof.path);
  if (receipt.format !== FREEZE || receipt.activation_eligible !== true || !same(receipt.legacy, l) || !same(receipt.producer, p) || receipt.recovery?.old_writer_allowed !== false || !Array.isArray(receipt.retained_revision_ids) || !Array.isArray(receipt.imported_models)) throw new Error('invalid or nonactivatable freeze receipt');
  if (!Array.isArray(receipt.retained_receipts) || !same([...receipt.retained_revision_ids].sort(), receipt.retained_receipts.map(row => row.id).sort()) || new Set(receipt.retained_revision_ids).size !== receipt.retained_revision_ids.length || receipt.retained_receipts.some(row => ![row.id, row.sha256, row.definition_sha256].every(value => SHA64.test(value ?? '')))) throw new Error('invalid retained history inventory in freeze receipt');
  fullCommit(root, l.final_commit);
  localGit(root, ['merge-base', '--is-ancestor', '--end-of-options', l.final_commit, 'HEAD']);
  const baselineIndex = committedFiles(root, l.final_commit, ['index.json']);
  if (baselineIndex.length !== 1 || baselineIndex[0].sha256 !== l.index_sha256) throw new Error('frozen legacy index digest mismatch');
  const inputs = frozenInputs(root, l.final_commit);
  if (sha256(stableJSON(signatures(inputs))) !== l.frozen_inputs_sha256) throw new Error('frozen legacy inputs digest mismatch');
  const bytes = readLocal(root, projection.path);
  if (sha256(bytes) !== projection.sha256) throw new Error('pinned shared compatibility projection digest mismatch');
  const index = indexDocument(bytes, projection.path);
  return {policy, receipt, bytes, index};
}
export function writeProjectionIndex(root) {
  const projected = verifyProjectionAuthority(root);
  if (!projected.bytes) throw new Error('projection-only policy is not active');
  const temporary = join(root, `.index-projection-${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, projected.bytes, {flag: 'wx'});
    verifyProjectionAuthority(root); // a late legacy edit invalidates this write
    renameSync(temporary, join(root, 'index.json'));
  } finally { if (existsSync(temporary)) rmSync(temporary); }
  return projected.index.models.length;
}

// Verifies retained data locally, without importing code from the shared repo.
// Every indexed revision is retained in the receipt, including historical and
// native-only resources which a legacy rollback writer may not understand.
function verifyCatalog(root) {
  const catalogBytes = readLocal(root, 'catalog.json'), catalog = json(catalogBytes, 'catalog.json');
  const {checksum, ...body} = catalog;
  if (catalog.format !== 'meaninggraph-catalog/draft-1' || !Array.isArray(catalog.models) || !Array.isArray(catalog.graphs) || checksum !== `sha256:${sha256(stableJSON(body))}` || catalog.revision_index?.path !== 'revisions/index.json') throw new Error('invalid native catalog/checksum');
  const indexBytes = readLocal(root, 'revisions/index.json');
  if (!SHA64.test(catalog.revision_index.sha256 ?? '') || sha256(indexBytes) !== catalog.revision_index.sha256) throw new Error('native revision index digest mismatch');
  const index = json(indexBytes, 'revisions/index.json');
  if (index.format !== 'meaninggraph-revision-index/draft-1' || !Array.isArray(index.revisions)) throw new Error('unknown native revision index');
  const revisions = new Map();
  for (const row of index.revisions) {
    if (!['model', 'meaning'].includes(row?.kind) || !SHA40.test(row.commit ?? '') || typeof row.address !== 'string' || !new RegExp(`^${row.kind === 'model' ? 'modelspec' : 'meaning'}:\\/\\/github\\.com\\/[A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+${row.kind === 'model' ? '\\/[A-Za-z_][A-Za-z0-9_]*' : ''}$`).test(row.address) || row.id !== revisionID(row.kind, row.address, row.commit) || row.path !== `revisions/$records/${row.id}.yaml` || revisions.has(row.id)) throw new Error('invalid or duplicate retained revision identity');
    const revisionBytes = readLocal(root, row.path), revision = json(revisionBytes, row.path);
    if (revision.format !== 'meaninggraph-revision/draft-1' || revision.id !== row.id || revision.kind !== row.kind || canonicalAddress(revision.address) !== canonicalAddress(row.address) || revision.commit !== row.commit || !repository(revision.repository) || !Array.isArray(revision.files) || !revision.files.length || !Array.isArray(revision.dependency_pins) || revision.definition?.path !== `definitions/${row.id}.json`) throw new Error('retained revision receipt mismatch');
    const evidence = [revision.source_record, ...revision.acquisition_record ? [revision.acquisition_record] : [], ...revision.files];
    const paths = new Set();
    for (const file of evidence) {
      if (!file || !safePath(file.path) || !SHA64.test(file.sha256 ?? '') || file.artifactPath !== artifactPath(file.sha256) || sha256(readLocal(root, file.artifactPath)) !== file.sha256) throw new Error('retained artifact/provenance digest mismatch');
    }
    for (const file of revision.files) { if (paths.has(file.path)) throw new Error('duplicate retained source path'); paths.add(file.path); }
    if (!SHA64.test(revision.definition.sha256 ?? '')) throw new Error('invalid definition digest');
    const definitionBytes = readLocal(root, revision.definition.path);
    if (sha256(definitionBytes) !== revision.definition.sha256) throw new Error('retained definition digest mismatch');
    const definition = json(definitionBytes, revision.definition.path);
    if (definition.format !== 'meaninggraph-definition/draft-1' || definition.kind !== row.kind || definition.revision_id !== row.id) throw new Error('retained definition identity mismatch');
    const aliases = new Set();
    for (const lock of revision.dependency_pins) { if (typeof lock?.alias !== 'string' || !lock.alias || aliases.has(lock.alias) || !SHA64.test(lock.revision_id ?? '')) throw new Error('invalid retained dependency lock'); aliases.add(lock.alias); }
    revisions.set(row.id, {revision, revisionBytes, definitionBytes});
  }
  for (const {revision} of revisions.values()) for (const lock of revision.dependency_pins) {
    const target = revisions.get(lock.revision_id)?.revision;
    if (!target || target.kind !== revision.kind || (revision.kind === 'model' ? target.module?.name : target.registry_id) !== lock.alias) throw new Error('unresolved retained dependency; no latest fallback');
  }
  const selected = new Set(), sourcePins = new Map();
  for (const [kind, entries] of [['model', catalog.models], ['meaning', catalog.graphs]]) for (const entry of entries) {
    const id = revisionID(kind, entry.address, entry.commit), item = revisions.get(id);
    if (!item || selected.has(`${kind}:${canonicalAddress(entry.address)}`) || entry.revision_id !== id || entry.id !== item.revision.registry_id || !same(entry.definition, item.revision.definition) || !repository(entry.repository) || entry.repository.toLowerCase() !== item.revision.repository.toLowerCase()) throw new Error('native catalog selection/receipt mismatch');
    selected.add(`${kind}:${canonicalAddress(entry.address)}`);
    const repo = entry.repository.toLowerCase(), pins = Object.entries(catalog.source_revisions ?? {}).filter(([key]) => key.toLowerCase() === repo);
    if (pins.length !== 1 || pins[0][1] !== entry.commit || sourcePins.has(repo) && sourcePins.get(repo) !== entry.commit) throw new Error('native catalog selected source pin mismatch');
    sourcePins.set(repo, entry.commit);
  }
  return {catalog, catalogBytes, revisions};
}
function inputState(root, commit, allowWorkingTree, allowDescendant = false) {
  fullCommit(root, commit);
  if (localGit(root, ['rev-parse', 'HEAD']).toString().trim() !== commit) {
    if (!allowDescendant) throw new Error('local input HEAD differs from explicit full SHA; final source moved');
    localGit(root, ['merge-base', '--is-ancestor', '--end-of-options', commit, 'HEAD']);
  }
  const dirty = localGit(root, ['status', '--porcelain=v1', '--untracked-files=all', '-z']).length > 0;
  if (dirty && !allowWorkingTree) throw new Error('dirty local input; use explicit nonactivatable working-copy rehearsal');
  return {dirty};
}
const indexBytes = models => Buffer.from(`${JSON.stringify({format: 'modelspec-registry/draft-1', checksum: `sha256:${sha256(JSON.stringify(models))}`, models}, null, 2)}\n`);
export function publishBundle(output, files, {beforeRename} = {}) {
  output = resolve(output);
  if (existsSync(output)) {
    const found = signatures(workingFiles(output, readdirSync(output)));
    const expected = [...files].map(([path, bytes]) => ({path, mode: '100644', sha256: sha256(bytes)})).sort((a, b) => a.path.localeCompare(b.path));
    if (!same(found, expected)) throw new Error('existing authority output differs; choose a new disjoint output');
    return false;
  }
  mkdirSync(dirname(output), {recursive: true});
  const staging = mkdtempSync(join(dirname(output), '.authority-prepare-'));
  try {
    for (const [path, bytes] of files) { if (!safePath(path)) throw new Error('unsafe authority bundle path'); mkdirSync(dirname(join(staging, path)), {recursive: true}); writeFileSync(join(staging, path), bytes, {flag: 'wx', mode: 0o644}); }
    beforeRename?.();
    if (existsSync(output)) throw new Error('authority output appeared during preparation');
    renameSync(staging, output);
  } finally { if (existsSync(staging)) rmSync(staging, {recursive: true}); }
  return true;
}
export function prepareAuthority({legacyRoot, legacyCommit, sharedRoot, sharedCommit, catalogRoot = sharedRoot, output, allowWorkingTree = false, previousReceipt, previousReceiptSHA256}) {
  legacyRoot = localRoot(legacyRoot); sharedRoot = localRoot(sharedRoot); catalogRoot = localRoot(catalogRoot);
  if (!output) throw new Error('a new disjoint output directory is required');
  const requestedOutput = resolve(output);
  const outputPath = existsSync(requestedOutput) ? localRoot(requestedOutput) : join(localRoot(dirname(requestedOutput)), basename(requestedOutput));
  for (const input of [legacyRoot, sharedRoot, catalogRoot]) if (outputPath === input || !relative(input, outputPath).startsWith(`..${sep}`) && relative(input, outputPath) !== '..' || !relative(outputPath, input).startsWith(`..${sep}`) && relative(outputPath, input) !== '..') throw new Error('authority output must be disjoint from every input tree');
  const priorAuthority = readAuthorityPolicy(legacyRoot, {baseCommit: ''});
  const forward = priorAuthority.mode === 'projection-only';
  if (forward) {
    verifyProjectionAuthority(legacyRoot, {baseCommit: ''});
    if (legacyCommit !== priorAuthority.legacy.final_commit) throw new Error('forward projection must retain the frozen legacy source SHA');
    if (previousReceipt && previousReceiptSHA256 !== priorAuthority.freeze_receipt.sha256) throw new Error('forward projection must chain the active freeze receipt');
    previousReceipt = previousReceipt ?? join(legacyRoot, priorAuthority.freeze_receipt.path);
    previousReceiptSHA256 = previousReceiptSHA256 ?? priorAuthority.freeze_receipt.sha256;
  }
  const legacyState = inputState(legacyRoot, legacyCommit, allowWorkingTree, forward), sharedState = inputState(sharedRoot, sharedCommit, allowWorkingTree);
  if (catalogRoot !== sharedRoot && !allowWorkingTree) throw new Error('uncommitted catalog output requires explicit nonactivatable working-copy rehearsal');
  if (!allowWorkingTree) {
    const scopes = ['catalog.json', 'modelspec-index.json', 'revisions', 'definitions', 'artifacts', 'imports/modelspec-registry.json'];
    if (!same(signatures(committedFiles(sharedRoot, sharedCommit, scopes)), workingFiles(sharedRoot, scopes))) throw new Error('shared catalog/artifacts differ from the pinned committed tree');
  }
  const protectedFiles = frozenInputs(legacyRoot, legacyCommit);
  const manifestBytes = readLocal(sharedRoot, 'imports/modelspec-registry.json'), manifest = json(manifestBytes, 'import manifest');
  if (manifest.format !== 'meaninggraph-import-source/v1' || manifest.repository !== LEGACY || manifest.commit !== legacyCommit || !manifest.records || Array.isArray(manifest.records)) throw new Error('import manifest/final legacy SHA mismatch');
  const models = protectedFiles.filter(file => /^models\/\$records\/[a-z0-9-]+\.yaml$/.test(file.path));
  if (!same(Object.keys(manifest.records).sort(), models.map(file => file.path.split('/').at(-1).slice(0, -5)).sort())) throw new Error('imported legacy identity set differs from frozen source');
  const imported = models.map(file => {
    const id = file.path.split('/').at(-1).slice(0, -5), expected = manifest.records[id], source = yaml(file.bytes, file.path);
    if (expected.path !== file.path || expected.sha256 !== file.sha256) throw new Error(`imported source record byte mismatch: ${id}`);
    return {id, address: source.address, commit: source.commit, repository: source.repository, path: file.path, sha256: file.sha256};
  });
  const oldIndex = committedFiles(legacyRoot, legacyCommit, ['index.json']);
  if (oldIndex.length !== 1) throw new Error('frozen legacy index is missing');
  const old = indexDocument(oldIndex[0].bytes, 'frozen legacy index');
  const projectionBytes = readLocal(catalogRoot, 'modelspec-index.json'), projection = indexDocument(projectionBytes, 'shared legacy projection');
  const {catalog, catalogBytes, revisions} = verifyCatalog(catalogRoot);
  const canonicalModels = values => [...values].map(value => `${value.id}:${canonicalAddress(value.address)}@${value.commit}`).sort();
  if (!same(canonicalModels(old.models), canonicalModels(imported))) throw new Error('frozen index does not describe every imported source identity/pin');
  if (!same(canonicalModels(projection.models), canonicalModels(catalog.models))) throw new Error('shared legacy projection omits or invents native model selections');
  const projectedCatalog=catalog.models.map(({revision_id,definition,...legacy})=>legacy).sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
  if(!same(projection.models,projectedCatalog))throw new Error('shared legacy projection differs from complete selected native model metadata');
  for (const source of imported) {
    const target = catalog.models.find(m => m.id === source.id);
    if (!target || canonicalAddress(target.address) !== canonicalAddress(source.address) || target.repository !== source.repository) throw new Error(`native import identity mismatch: ${source.id}`);
    if (!forward && target.commit !== source.commit) throw new Error(`initial native import selected pin mismatch: ${source.id}`);
    const original = revisions.get(revisionID('model', source.address, source.commit));
    if (!original) throw new Error(`original imported source pin was lost: ${source.id}`);
    const receipt = original.revision;
    const admission = receipt.source_record;
    if (admission.repository !== LEGACY || admission.path !== source.path || admission.sha256 !== source.sha256) throw new Error(`native import source-byte provenance mismatch: ${source.id}`);
    // First admission A stays immutable when preparation-only commits advance
    // the final legacy freeze to B. Prove both snapshots; never rewrite A to B.
    fullCommit(legacyRoot, admission.commit);
    try { localGit(legacyRoot, ['merge-base', '--is-ancestor', '--end-of-options', admission.commit, legacyCommit]); }
    catch { throw new Error(`native import admission is not on final legacy history: ${source.id}`); }
    for (const pin of new Set([admission.commit, legacyCommit])) {
      const evidence = committedFiles(legacyRoot, pin, [source.path]);
      if (evidence.length !== 1 || evidence[0].path !== source.path || evidence[0].sha256 !== admission.sha256) throw new Error(`native import admission/final source bytes differ: ${source.id}`);
    }
    source.admission_source_commit = admission.commit;
  }
  const importedNames = new Set(imported.map(m => m.id));
  const projectedOld = projection.models.filter(m => importedNames.has(m.id));
  const importedProjectionMatches = indexBytes(projectedOld).equals(oldIndex[0].bytes);
  if (!importedProjectionMatches && !forward) throw new Error('legacy index byte proof failed: imported compatibility entries changed');
  if (Boolean(previousReceipt) !== Boolean(previousReceiptSHA256)) throw new Error('previous receipt path requires its explicit reviewed SHA-256');
  if (previousReceipt) {
    const oldPath = resolve(previousReceipt), bytes = readLocal(localRoot(dirname(oldPath)), basename(oldPath));
    if (!SHA64.test(previousReceiptSHA256) || sha256(bytes) !== previousReceiptSHA256) throw new Error('previous recovery receipt digest mismatch');
    const previous = metadataJSON(bytes, 'previous receipt');
    if (previous.format !== FREEZE || !Array.isArray(previous.retained_receipts)) throw new Error('unsupported previous recovery receipt');
    for (const prior of previous.retained_receipts) {
      const next = revisions.get(prior.id);
      if (!next || sha256(next.revisionBytes) !== prior.sha256 || sha256(next.definitionBytes) !== prior.definition_sha256) throw new Error(`recovery would lose or mutate retained native history: ${prior.id}`);
    }
  }
  const producer = {repository: SHARED, commit: sharedCommit, catalog_sha256: sha256(catalogBytes), projection_sha256: sha256(projectionBytes)};
  const legacy = {repository: LEGACY, final_commit: legacyCommit, frozen_inputs_sha256: sha256(stableJSON(signatures(protectedFiles))), index_sha256: sha256(oldIndex[0].bytes)};
  const receipt = {format: FREEZE, activation_eligible: !allowWorkingTree && !legacyState.dirty && !sharedState.dirty && catalogRoot === sharedRoot, legacy, producer, import_manifest_sha256: sha256(manifestBytes), ...(previousReceipt ? {previous_receipt_sha256: previousReceiptSHA256} : {}), imported_models: imported, legacy_index_byte_proof: {frozen_index_sha256: sha256(oldIndex[0].bytes), current_imported_projection_matches: importedProjectionMatches, full_projection_matches: projectionBytes.equals(oldIndex[0].bytes)}, retained_revision_ids: [...revisions.keys()].sort(), retained_receipts: [...revisions].map(([id, r]) => ({id, sha256: sha256(r.revisionBytes), definition_sha256: sha256(r.definitionBytes)})).sort((a, b) => a.id.localeCompare(b.id)), recovery: {old_writer_allowed: false, preserve_shared_store: true, native_only_models: catalog.models.filter(m => !importedNames.has(m.id)).map(m => m.id).sort(), action: 'keep-read-only-or-use-forward-compatible-shared-writer'}};
  const receiptBytes = Buffer.from(`${stableJSON(receipt)}\n`), digest = sha256(receiptBytes);
  const policy = {format: POLICY, mode: 'projection-only', legacy, producer, freeze_receipt: {path: `authority/receipts/${digest}.json`, sha256: digest}, projection: {path: `authority/projections/${producer.projection_sha256}.json`, sha256: producer.projection_sha256}};
  const files = new Map([[policy.freeze_receipt.path, receiptBytes], [policy.projection.path, projectionBytes], ['authority-policy.projection-only.json', Buffer.from(`${JSON.stringify(policy, null, 2)}\n`)]]);
  // Verify HEADs and protected bytes again immediately before publishing output.
  inputState(legacyRoot, legacyCommit, allowWorkingTree, forward); inputState(sharedRoot, sharedCommit, allowWorkingTree); frozenInputs(legacyRoot, legacyCommit);
  publishBundle(outputPath, files);
  return {receipt, policy, output: outputPath};
}
