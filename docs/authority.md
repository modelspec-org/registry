# Legacy registry authority and compatibility

Local preparation only. The checked-in default remains `legacy-authoritative`;
this change does not activate a freeze, publish a projection or change production.
MeaningGraph is the umbrella registry for data models and semantic definitions.
ModelSpec formats, `modelspec://` addresses and this registry’s existing documents
remain supported compatibility contracts.

PROPOSED POLICY WIRE — IMPLEMENTATION RECOMMENDATION, ASTRA REVIEW REQUIRED
format=modelspec-registry-authority/v1
mode=legacy-authoritative | projection-only

Absent file and dormant mode preserve current legacy-authoritative behavior.
Projection-only additionally requires:
legacy={repository:fixed modelspec-org/registry URL, final_commit:40hex,
        frozen_inputs_sha256:64hex,index_sha256:64hex}
producer={repository:fixed meaninggraph/registry URL,commit:40hex,
          catalog_sha256:64hex,projection_sha256:64hex}
freeze_receipt={path:authority/receipts/<digest>.json,sha256:<digest>}
projection={path:authority/projections/<digest>.json,sha256:<digest>}

Receipt format=meaninggraph-authority-freeze/v1 contains activation_eligible,
matching legacy/producer pins, exact import-manifest SHA, original imported
id/address/source pin/record-byte hashes and `admission_source_commit`, frozen index byte proof, every retained
revision ID and receipt/definition byte hashes, and explicit recovery policy:
old_writer_allowed=false,preserve_shared_store=true,native_only_models list,
action=keep-read-only-or-use-forward-compatible-shared-writer.

The policy/receipt are reviewable checked-in attestations, not signatures or an
anonymous trust API. Source repo URLs are fixed; no arbitrary URL override,
protocol widening, dynamic import or executable reader code from shared inputs.
Git calls use argument arrays and the existing sanitized env/hook/fsmonitor/
replace-ref protections. Reads are from explicit local trees and Git blob objects.

ENFORCEMENT
- Protected legacy scopes are hardcoded models/, maintainers/, .ingitdb/,
  including .collection schemas, deletions/additions/modes and untracked files.
  Their working bytes must match the final committed source tree exactly.
- Full final source commit must exist and be an ancestor of the active checkout.
  Frozen index bytes are separately checked against the pinned baseline hash.
- Active loadModels refuses before acquisition. Active checkRegistry compares
  index.json with verified bundled projection bytes. Active build-index only
  writes that pinned artifact atomically, rechecking the fence before rename.
- CI AUTHORITY_BASE_COMMIT comes from the PR base / push-before event, not a
  candidate-provided URL/ref. Active policy removal/downgrade/frozen-identity
  changes fail. Candidate files cannot erase that committed-base policy.
- Forward shared artifact repins are supported under the permanent fence:
  frozen legacy identity stays exact, new receipt explicitly chains the previous
  receipt SHA, and every prior revision receipt/definition hash must remain.
  New native-only models may enter the compatibility artifact; old writer stays
  blocked. An active source may have newer compatibility commits descending
  from the frozen legacy commit, with protected bytes unchanged.

PREPARATION COMMAND
node scripts/prepare-authority.mjs
 --legacy-root <local legacy repo> --legacy-commit <full final SHA>
 --shared-root <local shared repo> --shared-commit <full reviewed shared SHA>
 --output <new disjoint directory>

Optional --catalog-root <staged output> is usable only together with
--allow-working-tree, which always marks the receipt NONACTIVATABLE, even if the
particular files happen to be clean. Root/shared paths and all SHAs are explicit.
A prior external recovery receipt additionally requires --previous-receipt <path>
--previous-receipt-sha256 <reviewed digest>. An already active local fence chains
its active receipt automatically and never changes the frozen legacy identity.

Activatable preparation requires clean local HEADs, exact pinned shared artifact
bytes committed in that shared tree, import manifest at the exact final legacy
source commit, a bijection of original IDs and record-byte hashes, exact model
source pins, valid native catalog/index checksums and selected per-repository
pins, and every retained revision/definition/source/provenance artifact digest and
exact dependency target/alias. It copies no executable code from inputs.
Initial imported legacy projection subset must serialize byte-for-byte to the
frozen legacy index. The real existing nine records/index are used by the tests.
A model's immutable first-admission commit may precede the final legacy freeze
commit. Preparation proves the admission commit exists on the final commit's
actual Git ancestry and reads the exact regular record blob at both commits;
both must match the retained source-record digest. Missing/shallow/unrelated
history, changed metadata bytes or a symlink fail. `admission_source_commit`
records that original fact separately from `legacy.final_commit`; no receipt is
rewritten to make the two commits equal. Initial preparation still requires HEAD
at the exact final freeze commit and the import manifest at that same commit.
A forward update may change current selections only while preserving original
imported exact revision provenance and the chained immutable historical receipts.

Output is only a new directory containing receipt, pinned projection and
"authority-policy.projection-only.json" candidate. Existing identical output is
an idempotent no-op; differing output fails. Staging is renamed atomically;
errors/interruption before rename leave no partial final directory. Neither input
repository is written. Heads/frozen bytes are checked again before output publish.
A new/late committed source write invalidates initial preparation's explicit SHA;
a protected data/schema/maintainer edit is refused even in working-copy mode.
