import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
import {parse as parseYaml} from 'yaml';
import {gitEnv, safeGitConfig} from './lib/git.mjs';
import {buildIndex, checkRegistry, loadModels} from './lib/registry.mjs';
import {assertLegacyWriter, prepareAuthority, publishBundle, readAuthorityPolicy, sha256, stableJSON, verifyProjectionAuthority, writeProjectionIndex} from './lib/authority.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const git = (root, ...args) => execFileSync('git', [...safeGitConfig, '-C', root, ...args], {env: gitEnv(), stdio: 'pipe'}).toString().trim();
const put = (root, path, bytes) => { mkdirSync(dirname(join(root,path)), {recursive:true}); writeFileSync(join(root,path),bytes); };
const commit = root => { git(root,'add','-A'); git(root,'-c','user.name=fixture','-c','user.email=fixture@example.test','-c','commit.gpgsign=false','commit','-q','-m','fixture'); return git(root,'rev-parse','HEAD'); };
const revisionId = (address, sha) => sha256(JSON.stringify(['meaninggraph-revision/v1','model',address,sha]));
const artifactPath = sha => `artifacts/sha256/${sha.slice(0,2)}/${sha}`;

function setup(t,{nativeOnly=false,history=false}={}) {
  const scratch=mkdtempSync(join(tmpdir(),'authority-test-'));
  t.after(()=>rmSync(scratch,{recursive:true,force:true}));
  const legacy=join(scratch,'legacy'),shared=join(scratch,'shared'),output=join(scratch,'prepared');
  mkdirSync(legacy);mkdirSync(shared);
  for(const path of ['models','maintainers','.ingitdb'])cpSync(join(root,path),join(legacy,path),{recursive:true});
  const authority=readAuthorityPolicy(root,{baseCommit:''});
  if(authority.mode==='projection-only')put(legacy,'index.json',git(root,'show',`${authority.legacy.final_commit}:index.json`)+'\n');
  else cpSync(join(root,'index.json'),join(legacy,'index.json'));
  git(legacy,'init','-q','-b','main');git(shared,'init','-q','-b','main');
  const legacyCommit=commit(legacy);
  const models=JSON.parse(readFileSync(join(legacy,'index.json'),'utf8')).models;
  const manifest={format:'meaninggraph-import-source/v1',repository:'https://github.com/modelspec-org/registry',commit:legacyCommit,records:{}};
  const rows=[],revisions=new Map(),selected=[];
  const artifact=(path,bytes,mediaType)=>{bytes=Buffer.from(bytes);const digest=sha256(bytes);put(shared,artifactPath(digest),bytes);return {path,mediaType,sha256:digest,artifactPath:artifactPath(digest)};};
  const retain=(m,{old=false}={})=>{
    const id=revisionId(m.address,m.commit),path=`models/$records/${m.id}.yaml`;
    const imported=existsSync(join(legacy,path));
    const source=imported?readFileSync(join(legacy,path)):Buffer.from(`title: Native only\naddress: ${m.address}\n`);
    const sourceDigest=sha256(source);put(shared,artifactPath(sourceDigest),source);
    const ast={modelspec:m.modelspec,module:{id:m.module_id,name:m.module,version:m.module_version},records:{Item:{fields:{value:{type:'string'}}}}};
    const files=[artifact(m.files.source,'record "Item" {\n field "value" { type = "string" }\n}\n','application/hcl'),artifact(m.files.json,JSON.stringify(ast),'application/json')];
    const defBytes=Buffer.from(`${JSON.stringify({format:'meaninggraph-definition/draft-1',kind:'model',revision_id:id,ast})}\n`),definition={path:`definitions/${id}.json`,sha256:sha256(defBytes)};
    put(shared,definition.path,defBytes);
    const revision={format:'meaninggraph-revision/draft-1',kind:'model',id,address:m.address,registry_id:m.id,repository:m.repository,commit:m.commit,source_record:{repository:imported?'https://github.com/modelspec-org/registry':'https://github.com/meaninggraph/registry',commit:legacyCommit,path,sha256:sourceDigest,artifactPath:artifactPath(sourceDigest)},format_identifier:m.modelspec,module:ast.module,source_paths:{hcl:m.files.source,json:m.files.json},dependency_pins:[],files,definition,licences:{model:m.licence},maintainers:['trakhimenok'],logical_digest:{algorithm:'meaninggraph-logical-digest/v1',sha256:'a'.repeat(64)}};
    put(shared,`revisions/$records/${id}.yaml`,JSON.stringify(revision));
    rows.push({kind:'model',address:m.address,commit:m.commit,id,path:`revisions/$records/${id}.yaml`});revisions.set(id,revision);
    if(!old)selected.push({...m,revision_id:id,definition});
    if(imported&&!old)manifest.records[m.id]={path,sha256:sourceDigest};
    return revision;
  };
  models.forEach(m=>retain(m));
  if(nativeOnly){const extra={...models[0],id:'native-only',address:'modelspec://github.com/acme/native/Native',repository:'https://github.com/acme/native',commit:'f'.repeat(40),module:'Native',module_id:'github.com/acme/native/Native',module_version:'1.0.0',modelspec:'1.0-draft-2',files:{source:'native.modelspec.hcl',json:'native.modelspec.json'},records:[{name:'Keyless',fields:[{name:'nested',type:'component',component:'Recursive'}]}]};models.push(extra);retain(extra);}
  if(history)retain({...models[0],commit:'e'.repeat(40)},{old:true});
  put(shared,'imports/modelspec-registry.json',JSON.stringify(manifest));
  const publish=()=>{
    const indexBytes=Buffer.from(`${JSON.stringify({format:'meaninggraph-revision-index/draft-1',revisions:rows})}\n`);put(shared,'revisions/index.json',indexBytes);
    const body={format:'meaninggraph-catalog/draft-1',graphs:[],models:selected,source_revisions:Object.fromEntries(selected.map(m=>[m.repository,m.commit])),revision_index:{path:'revisions/index.json',sha256:sha256(indexBytes)}};
    put(shared,'catalog.json',`${stableJSON({...body,checksum:`sha256:${sha256(stableJSON(body))}`})}\n`);
    put(shared,'modelspec-index.json',buildIndex(models));
  };
  publish();const sharedCommit=commit(shared);
  const options={legacyRoot:legacy,legacyCommit,sharedRoot:shared,sharedCommit,output};
  const activate=()=>{
    const result=prepareAuthority(options);
    cpSync(join(output,'authority'),join(legacy,'authority'),{recursive:true});
    put(legacy,'authority-policy.json',readFileSync(join(output,'authority-policy.projection-only.json')));
    return result;
  };
  return {scratch,legacy,shared,output,models,manifest,rows,revisions,selected,publish,activate,options,retain};
}

test('absent and dormant policy preserve legacy authority without requiring Git or shared inputs',t=>{
  const f=setup(t);
  assert.equal(readAuthorityPolicy(f.legacy).mode,'legacy-authoritative');assert.doesNotThrow(()=>assertLegacyWriter(f.legacy));
  put(f.legacy,'authority-policy.json',JSON.stringify({format:'modelspec-registry-authority/v1',mode:'legacy-authoritative'}));
  assert.equal(readAuthorityPolicy(f.legacy).mode,'legacy-authoritative');assert.doesNotThrow(()=>assertLegacyWriter(f.legacy));
  const plain=join(f.scratch,'not-git');mkdirSync(plain);assert.equal(readAuthorityPolicy(plain).mode,'legacy-authoritative');
});

test('prepares a deterministic atomic freeze bundle with byte-exact nine-model compatibility',t=>{
  const f=setup(t),first=prepareAuthority(f.options),second=prepareAuthority(f.options);
  assert.equal(first.receipt.activation_eligible,true);assert.equal(first.receipt.imported_models.length,9);
  assert.equal(first.receipt.legacy_index_byte_proof.full_projection_matches,true);
  assert.deepEqual(first,second);assert.equal(readAuthorityPolicy(f.legacy).mode,'legacy-authoritative');
  assert.deepEqual(readFileSync(join(f.output,first.policy.projection.path)),readFileSync(join(f.legacy,'index.json')));
  assert.equal(first.receipt.legacy.final_commit,f.options.legacyCommit);
});

test('projection-only policy blocks the old loader and check/index use only pinned shared bytes',t=>{
  const f=setup(t);f.activate();
  assert.throws(()=>loadModels({root:f.legacy,urlFor:()=>{throw new Error('network');}}),/legacy writer is frozen/);
  assert.deepEqual(checkRegistry({root:f.legacy}),{problems:[],notices:[],models:9});
  put(f.legacy,'index.json','wrong');assert.match(checkRegistry({root:f.legacy}).problems[0],/pinned shared-registry projection/);
  assert.equal(writeProjectionIndex(f.legacy),9);
  assert.deepEqual(readFileSync(join(f.legacy,'index.json')),readFileSync(join(f.shared,'modelspec-index.json')));
});

test('final freeze preserves earlier immutable admission after a preparation-only commit',t=>{
  const f=setup(t),admission=f.options.legacyCommit;
  const before=[...f.revisions].map(([id])=>[id,readFileSync(join(f.shared,`revisions/$records/${id}.yaml`))]);
  put(f.legacy,'docs/preparation.md','Dormant preparation only.\n');
  f.options.legacyCommit=commit(f.legacy);
  f.manifest.commit=f.options.legacyCommit;
  put(f.shared,'imports/modelspec-registry.json',JSON.stringify(f.manifest));
  f.options.sharedCommit=commit(f.shared);
  const result=prepareAuthority(f.options);
  assert.notEqual(result.receipt.legacy.final_commit,admission);
  assert.equal(result.receipt.activation_eligible,true);
  assert.equal(result.receipt.imported_models.length,9);
  assert.ok(result.receipt.imported_models.every(model=>model.admission_source_commit===admission));
  for(const [id,bytes]of before)assert.deepEqual(readFileSync(join(f.shared,`revisions/$records/${id}.yaml`)),bytes);
});

test('earlier admission requires complete actual ancestry and identical regular record bytes',async t=>{
  for(const variant of ['missing','unrelated','path','symlink','changed-final-metadata'])await t.test(variant,t=>{
    const f=setup(t),revision=[...f.revisions.values()][0],path=revision.source_record.path;
    if(variant==='missing')revision.source_record.commit='a'.repeat(40);
    if(variant==='unrelated')revision.source_record.commit=git(f.legacy,'-c','user.name=fixture','-c','user.email=fixture@example.test','commit-tree','-m','unrelated admission',git(f.legacy,'rev-parse','HEAD^{tree}'));
    if(variant==='path')revision.source_record.path='models/$records/not-the-source.yaml';
    if(variant==='symlink'){
      const bytes=readFileSync(join(f.legacy,path));rmSync(join(f.legacy,path));symlinkSync('not-a-record',join(f.legacy,path));
      revision.source_record.commit=commit(f.legacy);rmSync(join(f.legacy,path));put(f.legacy,path,bytes);
    }
    if(variant==='changed-final-metadata'){
      const bytes=Buffer.concat([readFileSync(join(f.legacy,path)),Buffer.from('\n# late metadata\n')]);put(f.legacy,path,bytes);
      f.manifest.records[revision.registry_id].sha256=sha256(bytes);
    }
    put(f.legacy,'docs/preparation.md','Preparation at final freeze.\n');f.options.legacyCommit=commit(f.legacy);
    f.manifest.commit=f.options.legacyCommit;put(f.shared,'imports/modelspec-registry.json',JSON.stringify(f.manifest));
    put(f.shared,`revisions/$records/${revision.id}.yaml`,JSON.stringify(revision));f.options.sharedCommit=commit(f.shared);
    assert.throws(()=>prepareAuthority(f.options));assert.equal(existsSync(f.output),false);
  });
});

for(const path of ['models/$records/chinook.yaml','models/.collection/definition.yaml','maintainers/$records/trakhimenok.yaml','.ingitdb/root-collections.yaml'])test(`projection-only fence refuses late edit to ${path}`,t=>{
  const f=setup(t);f.activate();put(f.legacy,path,`${readFileSync(join(f.legacy,path),'utf8')}\n# late write\n`);
  assert.throws(()=>verifyProjectionAuthority(f.legacy),/changed after the frozen source commit/);
  assert.throws(()=>writeProjectionIndex(f.legacy),/changed after the frozen source commit/);
});

test('a late committed legacy write invalidates the full-SHA freeze preparation',t=>{
  const f=setup(t);put(f.legacy,'models/$records/chinook.yaml',`${readFileSync(join(f.legacy,'models/$records/chinook.yaml'),'utf8')}\n# late\n`);commit(f.legacy);
  assert.throws(()=>prepareAuthority(f.options),/HEAD differs.*final source moved/);assert.equal(existsSync(f.output),false);
});

test('active policy cannot be deleted or downgraded relative to the trusted committed CI base',t=>{
  const f=setup(t);f.activate();const baseCommit=commit(f.legacy);
  put(f.legacy,'authority-policy.json',JSON.stringify({format:'modelspec-registry-authority/v1',mode:'legacy-authoritative'}));
  assert.throws(()=>readAuthorityPolicy(f.legacy,{baseCommit}),/cannot be removed, downgraded/);
  rmSync(join(f.legacy,'authority-policy.json'));
  assert.throws(()=>readAuthorityPolicy(f.legacy,{baseCommit}),/cannot be removed, downgraded/);
});

test('input SHA, dirty source, imported-byte and shared-artifact mismatches fail before output',async t=>{
  for(const variant of ['sha','dirty','manifest','artifact','index'])await t.test(variant,t=>{
    const f=setup(t);
    if(variant==='sha')f.options.sharedCommit='1'.repeat(40);
    if(variant==='dirty')put(f.shared,'new-uncommitted','data');
    if(variant==='manifest'){f.manifest.records.chinook.sha256='a'.repeat(64);put(f.shared,'imports/modelspec-registry.json',JSON.stringify(f.manifest));f.options.sharedCommit=commit(f.shared);}
    if(variant==='artifact'){const r=[...f.revisions.values()][0];put(f.shared,r.files[0].artifactPath,'tampered');f.options.sharedCommit=commit(f.shared);}
    if(variant==='index'){put(f.shared,'modelspec-index.json','tampered');f.options.sharedCommit=commit(f.shared);}
    assert.throws(()=>prepareAuthority(f.options));assert.equal(existsSync(f.output),false);
  });
});

test('working-copy rehearsal is explicit, nonactivatable and cannot permit changed frozen records',t=>{
  const f=setup(t);put(f.shared,'uncommitted-note','note');
  const result=prepareAuthority({...f.options,allowWorkingTree:true});assert.equal(result.receipt.activation_eligible,false);
  cpSync(join(f.output,'authority'),join(f.legacy,'authority'),{recursive:true});put(f.legacy,'authority-policy.json',readFileSync(join(f.output,'authority-policy.projection-only.json')));
  assert.throws(()=>verifyProjectionAuthority(f.legacy),/nonactivatable/);
  rmSync(join(f.legacy,'authority-policy.json'));
  put(f.legacy,'models/$records/chinook.yaml','late');
  assert.throws(()=>prepareAuthority({...f.options,output:join(f.scratch,'other'),allowWorkingTree:true}),/changed after the frozen source commit/);
});

test('recovery inventory preserves native-only registrations and exact historical receipts',t=>{
  const f=setup(t,{nativeOnly:true,history:true}),result=prepareAuthority(f.options);
  assert.equal(result.receipt.retained_revision_ids.length,11);assert.deepEqual(result.receipt.recovery.native_only_models,['native-only']);
  assert.equal(result.receipt.recovery.old_writer_allowed,false);assert.equal(result.receipt.recovery.preserve_shared_store,true);
  assert.equal(result.receipt.legacy_index_byte_proof.full_projection_matches,false);
  const receiptPath=join(f.output,result.policy.freeze_receipt.path),receiptSHA=sha256(readFileSync(receiptPath));
  const missing=f.rows.find(row=>row.commit==='e'.repeat(40));f.rows.splice(f.rows.indexOf(missing),1);f.publish();f.options.sharedCommit=commit(f.shared);
  assert.throws(()=>prepareAuthority({...f.options,output:join(f.scratch,'recovery'),previousReceipt:receiptPath,previousReceiptSHA256:receiptSHA}),/lose or mutate retained native history/);
});

test('interrupted publication leaves no output and a different existing output is never overwritten',t=>{
  const scratch=mkdtempSync(join(tmpdir(),'authority-atomic-'));t.after(()=>rmSync(scratch,{recursive:true,force:true}));
  const out=join(scratch,'output'),files=new Map([['authority/receipt.json',Buffer.from('receipt')]]);
  assert.throws(()=>publishBundle(out,files,{beforeRename(){throw new Error('interrupted');}}),/interrupted/);
  assert.equal(existsSync(out),false);assert.deepEqual(readdirSync(scratch),[]);
  assert.equal(publishBundle(out,files),true);assert.equal(publishBundle(out,files),false);
  assert.throws(()=>publishBundle(out,new Map([['authority/receipt.json',Buffer.from('different')]])),/existing authority output differs/);
  assert.equal(readFileSync(join(out,'authority/receipt.json'),'utf8'),'receipt');
});


test('forward shared-producer repin chains the receipt and keeps frozen inputs and all prior history',t=>{
  const f=setup(t,{history:true});const first=f.activate(),baseCommit=commit(f.legacy);
  const extra={...f.models[0],id:'native-only',address:'modelspec://github.com/acme/native/Native',repository:'https://github.com/acme/native',commit:'f'.repeat(40),module:'Native',module_id:'github.com/acme/native/Native',module_version:'1.0.0',modelspec:'1.0-draft-2',files:{source:'native.modelspec.hcl',json:'native.modelspec.json'},records:[]};
  f.models.push(extra);f.retain(extra);f.publish();
  const nextOptions={...f.options,sharedCommit:commit(f.shared),output:join(f.scratch,'forward')};
  const next=prepareAuthority(nextOptions);
  assert.equal(next.receipt.activation_eligible,true);assert.equal(next.receipt.previous_receipt_sha256,first.policy.freeze_receipt.sha256);
  assert.deepEqual(next.policy.legacy,first.policy.legacy);assert.equal(next.receipt.retained_revision_ids.length,11);
  cpSync(join(nextOptions.output,'authority'),join(f.legacy,'authority'),{recursive:true});put(f.legacy,'authority-policy.json',readFileSync(join(nextOptions.output,'authority-policy.projection-only.json')));
  assert.doesNotThrow(()=>verifyProjectionAuthority(f.legacy,{baseCommit}));
  assert.throws(()=>assertLegacyWriter(f.legacy),/legacy writer is frozen/);
  assert.equal(writeProjectionIndex(f.legacy),10);
  assert.equal(JSON.parse(readFileSync(join(f.legacy,'index.json'),'utf8')).models.some(model=>model.id==='native-only'),true);
  // Rewriting the active policy without a chained preservation receipt fails CI.
  const bad=JSON.parse(readFileSync(join(f.legacy,'authority-policy.json'),'utf8'));
  const receipt=JSON.parse(readFileSync(join(f.legacy,bad.freeze_receipt.path),'utf8'));receipt.retained_receipts.pop();
  const bytes=JSON.stringify(receipt),digest=sha256(bytes);bad.freeze_receipt={path:`authority/receipts/${digest}.json`,sha256:digest};put(f.legacy,bad.freeze_receipt.path,bytes);put(f.legacy,'authority-policy.json',JSON.stringify(bad));
  assert.throws(()=>verifyProjectionAuthority(f.legacy,{baseCommit}),/loses or mutates retained native history/);
});


test('projection-only writer refuses a tampered pinned compatibility artifact',t=>{
  const f=setup(t),result=f.activate();put(f.legacy,result.policy.projection.path,'tampered projection');
  assert.throws(()=>writeProjectionIndex(f.legacy),/compatibility projection digest mismatch/);
  assert.deepEqual(readFileSync(join(f.legacy,'index.json')),readFileSync(join(f.shared,'modelspec-index.json')));
});


test('committed active authority cannot be removed locally to reopen the legacy writer without CI environment',t=>{
 const f=setup(t);f.activate();commit(f.legacy);
 rmSync(join(f.legacy,'authority-policy.json'));
 assert.throws(()=>readAuthorityPolicy(f.legacy),/cannot be removed, downgraded/);
 assert.throws(()=>assertLegacyWriter(f.legacy),/cannot be removed, downgraded/);
 assert.throws(()=>loadModels({root:f.legacy}),/cannot be removed, downgraded/);
});

test('forward compatibility projections retain full selected model metadata, including fields and native-only entries',t=>{
 for(const nativeOnly of [false,true]){
  const f=setup(t,{nativeOnly});f.activate();commit(f.legacy);
  const projection=JSON.parse(readFileSync(join(f.shared,'modelspec-index.json'),'utf8'));
  const target=projection.models.find(m=>nativeOnly?m.id==='native-only':true);target.records=[];delete target.entities;
  projection.checksum='sha256:'+sha256(JSON.stringify(projection.models));put(f.shared,'modelspec-index.json',JSON.stringify(projection));
  const sharedCommit=commit(f.shared);
  assert.throws(()=>prepareAuthority({...f.options,sharedCommit,output:join(f.scratch,'tampered-forward')}),/differs from complete selected native model metadata/);
 }
});
