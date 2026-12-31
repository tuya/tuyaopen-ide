# Gitee mirror operations

The workflow owns the Gitee release named `TuyaOpen CLI` on `global` and reserves
`tuya-runtime-a` and `tuya-runtime-b` for switching releases. Leave these tags
and the staging and previous release names under workflow control. A staging
prerelease can be incomplete. Distribute only the fixed `global` URLs.

The source consists of four archives, two installers and `runtime-index.json`.
The verified index supplies the runtime version in `runtimeVersion` and the CLI version in `components.openCli`. The CLI and runtime can have different versions. Release notes are display text.
The job validates both installer pins and every platform digest before promotion.

## What to expect during a sync

1. The old release serves downloads while the job fills a separate prerelease.
   The job reuses verified attachments from interrupted runs. Only the inactive
   release can have attachments deleted.
2. The workflow tests retagging on the inactive release, verifies the staged
   downloads, then rechecks the source and attachment IDs.
3. Gitee exposes separate release updates. Moving the old release aside and
   assigning `global` to the new one takes two requests. A brief 404 or stale
   cache response is possible. Clients spanning the switch may need to retry.
4. The workflow downloads all seven public URLs in parallel, verifies each
   SHA-256 and rechecks release and attachment IDs before saving a receipt.
   A persistent mismatch or a 15-minute download timeout triggers recovery.
   The job defers promotion if less than 25 minutes remain in its script budget. The old release remains available for recovery until the next update
   reuses it. At most two managed releases are needed.

## Recovery

- If Gitee rejects or ignores the inactive tag change, investigate the API
  response before retrying. Do not remove the live archives to force an update.
- For a slow link, run **Mirror global release to Gitee** on master with
  **fill_missing** to refresh missing or outdated archives on separate runners.
  One job reserves the staging ID, tag and source fingerprint. Each worker
  verifies its archive by digest. The final job verifies the same reservation
  and the whole set before switching.
- If promotion fails, the workflow checks actual release ownership before
  attempting recovery. If a runner stops in the gap, rerun the same workflow
  without **fill_missing**. It restores the previous release into a vacant
  `global` before fetching GitHub. If it reports ambiguous state, inspect
  release IDs and reserved names before making any manual changes.
- After the first deployment, check all seven public download URLs and compare
  their SHA-256 digests against GitHub. Validate tag reassignment on a disposable
  Gitee repository before relying on it for a production cutover.
