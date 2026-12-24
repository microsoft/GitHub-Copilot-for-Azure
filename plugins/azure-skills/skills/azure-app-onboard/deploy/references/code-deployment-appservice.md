# Code Deployment — App Service & Functions

After IaC deployment creates the Azure resources, deploy application code.

> ⛔ **`--subscription {subscriptionId}` on EVERY subscription-scoped `az` command.** Tenant/local commands reject it (`unrecognized arguments`): `az ad ...`, `az bicep ...`, `az config ...`.

> ⛔ **Verify `SCM_DO_BUILD_DURING_DEPLOYMENT=true` is active BEFORE deploying.** ARM timing can delay propagation. Check: `az webapp config appsettings list -g {rg} -n {app} --query "[?name=='SCM_DO_BUILD_DURING_DEPLOYMENT'].value" -o tsv`. If not `true`: `az webapp config appsettings set -g {rg} -n {app} --settings SCM_DO_BUILD_DURING_DEPLOYMENT=true ENABLE_ORYX_BUILD=true`. Wait 10s. If `az webapp deploy` reports "Build successful. Time: 0(s)", Oryx was skipped — fix settings and redeploy; Kudu zipdeploy is last resort (§ Kudu Zipdeploy).

> ⛔ **`ORYX_DISABLE_COMPRESSION=true`** and **`WEBSITES_CONTAINER_START_TIME_LIMIT=1800`** must be in Bicep app settings (from `prepare-plan.json.deployStrategy.requiredAppSettings`).

## Pre-Deploy Verification (Step 6a)

> ⛔ **TypeScript projects:** Oryx with `NODE_ENV=production` skips devDependencies. If `typescript`, `@types/*`, or build tools are in `devDependencies`, move them to `dependencies` before deploy. Alternative: set `NPM_CONFIG_PRODUCTION=false` as app setting so Oryx installs devDeps during build.

> ⛔ **Wait for App Service to stabilize** (F1: 30-120s cold start). Poll `az webapp show -g {rg} -n {app} --query state` every 10s, max 2 min. If not `Running`, check logs.

When `deployStrategy.codeDeployPattern == "startup-install"`, surface: "⚠️ First cold start: 2-5 min (native module compilation)."

## Zip Deploy (Step 6b)

**Deploy method — `az webapp deploy` (OneDeploy, Entra auth) for ALL runtimes:**

```powershell
az webapp deploy --subscription {sub} -g {rg} -n {app} --type zip --src-path app.zip
```

OneDeploy runs Oryx (Python, Node.js, Ruby, PHP) when `SCM_DO_BUILD_DURING_DEPLOYMENT=true` + `ENABLE_ORYX_BUILD=true` (verified in Step 6a) — log shows `Running oryx build...`. Works with SCM basic auth **disabled**.

⛔ **NEVER enable SCM basic auth to deploy.** Org policy (DeployIfNotExists) may disable it mid-deploy → Kudu basic-auth calls fail with 401.
⛔ **NEVER use `az webapp deployment source config-zip`** — deprecated.
⛔ **`--track-status` defaults to `true` on Linux** and can time out on slow cold starts — if so, rerun with `--track-status false` and verify with your own health probes. Do not treat a status-tracking timeout alone as a failed deploy.
⛔ **New app stalls on Kudu warm-up** (no output for >3 min before upload): rerun with `--enable-kudu-warmup false`.

Prerequisites:
- Runtime manifest must be at the zip root — Oryx detects the runtime from it:
  - Python: `requirements.txt` (or `pyproject.toml`)
  - Node.js: `package.json` + `package-lock.json` (⚠️ Oryx ignores `pnpm-lock.yaml`/`yarn.lock` — see [deploy-strategy.md](../../prepare/references/deploy-strategy.md) Pattern A)
  - Ruby: `Gemfile`
  - PHP: `composer.json`
- Do NOT pre-install packages locally — let Oryx run the install remotely

### Kudu Zipdeploy (Last-Resort Fallback)

Use ONLY if OneDeploy demonstrably skipped the build (`Build successful. Time: 0(s)` or no Oryx lines in the log) AND SCM basic auth is already allowed (`basicPublishingCredentialsPolicies/scm` allow = `true`) and permitted by org policy. Otherwise fix app settings and retry OneDeploy, or escalate.

```powershell
$creds = az webapp deployment list-publishing-credentials --subscription {sub} -g {rg} -n {app} --query "{user:publishingUserName, pass:publishingPassword}" -o json | ConvertFrom-Json
$auth = [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes("$($creds.user):$($creds.pass)"))
Invoke-WebRequest -Uri "https://{app}.scm.azurewebsites.net/api/zipdeploy?isAsync=true" -Method POST -InFile $zipPath -Headers @{Authorization="Basic $auth"} -ContentType "application/zip" -UseBasicParsing
for ($i = 1; $i -le 40; $i++) {
  Start-Sleep -Seconds 15
  $deploy = (Invoke-WebRequest -Uri "https://{app}.scm.azurewebsites.net/api/deployments/latest" -Headers @{Authorization="Basic $auth"} -UseBasicParsing).Content | ConvertFrom-Json
  if ($deploy.complete -eq $true) { break }
}
```

> **SCM basic auth:** IaC sets `scm`/`ftp` `allow: false`. Deploy never toggles it; Step 7 only verifies it is still `false`.
**Zip creation:** Use `System.IO.Compression.ZipFile` with relative paths from workspace root. **On Windows, normalize entry paths: `$entryName = $relativePath.Replace('\', '/')` — ZipFile preserves backslashes which Linux App Service cannot resolve.** Never use `Compress-Archive -Path $files.FullName` — absolute paths flatten the directory structure, causing app crashes (`./src/app` not found). **On Linux/macOS** (no PowerShell, and a fresh Ubuntu may lack `zip`): `zip -r ../app.zip . -x '.git/*' 'node_modules/*' '.copilot-azure/*'`; without `zip`, copy the files to ship into a staging folder and run `python3 -m zipfile -c app.zip <staging>/.` (no exclude support).

## Database Post-Deploy Verification

> ⛔ **You MUST read [`database-post-deploy.md`](database-post-deploy.md)** for migration discovery, execution via App Service SSH, error handling, and PostgreSQL-specific checks.
