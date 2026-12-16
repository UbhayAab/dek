# Dek auth-code delivery and contention

## L1. Verify the candidate

Issue, verify and fallback claim remain service-only. A real issuance gets a persisted UUID. Mailer uses it for both `idempotencyKey` and `sourceRecord`. The Edge Function treats provider acceptance, pending work and suppression separately. It reconciles uncertain results by UUID and retries at most one Mailer POST with the same key when the status lookup reports an unrecorded key. Queued and in-progress jobs retain their Mailer job IDs for follow-up.

Direct SES requires a durable, terminal Mailer job whose credentialed status proves zero provider attempts, a null provider receipt and loss of its in-memory payload. It also requires an atomic fallback claim for this issuance. A bare timeout, missing status row, suppression, or policy refusal never authorizes SES. This restricts the independent path during outages that prevent Mailer from returning a definitive status. A direct SES send with an ambiguous result is never retried. Both functions use the shared SES signer and fixed branding. The signed `auth-email` hook keeps its existing email-change and refusal behavior.

Migration `0932` keeps the existing RPC signatures, address/IP/invite quotas, cooldowns, expiry, and attempt limits. Rolling-hour project and invite-wide quotas use row slots that skip locks held by other issuances. It seeds the slots from the preceding hour inside the migration. Address, IP and individual-invite locks serialize their own quota checks with a 110 ms lock budget. A shared office IP and a shared invite remain rate-limit scopes. The Edge request budget is 4.5 seconds from handler entry, with up to 900 ms for the issuance RPC. Dek web retains the prior request token through a failed resend, honors retry delays, blocks duplicate clicks, and offers the existing sign-in alternatives and 30-second recovery guidance.

Run from the candidate root in PowerShell. Use a fresh, disposable PostgreSQL 17 instance bound to loopback on port 55486 and trust authentication for its test user. The test creates fixture schema and data in the named database.

```powershell
npm ci
node --test supabase/tests/plat-functions.test.mjs
node --experimental-vm-modules --test supabase/tests/auth-code-branding206.node.mjs supabase/tests/auth-email-compat206.node.mjs supabase/tests/auth-code-template206.node.mjs
createdb -h 127.0.0.1 -p 55486 -U postgres dek_auth_rehearsal
$env:DEK_AUTH_TEST_DATABASE_URL = 'postgres://postgres@127.0.0.1:55486/dek_auth_rehearsal'
node --test supabase/tests/auth-code-concurrency.node.mjs
npm run typecheck
```

The local PostgreSQL rehearsal passed six cases. Independent issuance measured 69.5 ms p95, including the local round trip, while an issuance transaction remained open. The old functions stalled in that scenario. All 44 function checks and 35 hook, branding and template checks passed. The function tests inject retries, ambiguous acceptance, suppression and refusals and check the stable Mailer key and the single fallback claim.

The five mock cases passed in local Chromium with the actual form and auth client mounted in an isolated fixture. It used cached dependencies and replaced the surrounding app, session store, and Google flow with local fixtures. The locked web dependencies were unavailable offline. Repeat the browser checks with the full app and run typecheck before release.

With port 5173 free and local Chromium installed, run from a fresh PowerShell in the same checkout. This subset mocks the authentication endpoint and blocks other external browser requests. Other cases in this spec use hosted fixtures and must stay outside this run.

```powershell
$env:VITE_SUPABASE_URL = 'https://dek-auth-fixture.invalid'
$env:VITE_SUPABASE_PUBLISHABLE_KEY = 'fixture-key'
npx playwright test -c apps/web/e2e/platform/playwright.config.ts auth.spec.ts -g 'mocked code recovery'
Remove-Item Env:VITE_SUPABASE_URL, Env:VITE_SUPABASE_PUBLISHABLE_KEY
```

## L2. Release order for Claude

1. Verify that `0932` is free on the destination branch and hosted ledger, and that the candidate is the reviewed clean checkout. Complete L1. Confirm that the existing Mailer key has both `TRANSACTIONAL_SEND` and `TRANSACTIONAL_READ` for this project. Inspect the configured Dek and Arc template render and sender. For direct SES, follow the private-file workflow in `RELEASE.md`, include `SES_AUTH_CONFIGURATION_SET`, and use a send-only identity for `no-reply@auth.jarurat.care` in `ap-south-1`.
2. Apply on the configured Supabase test branch first. Verify function grants, RPC responses and PostgREST's `statement_timeout` hoisting on that branch. A brief fixture lock should return `busy` with a 503 and the handler should remain inside its response budget. The hosted migration runner reloads the schema cache. If deploying edge functions to the test branch, use its reviewed, distinct project ref and only test Mailer/Supabase configuration. Release branch smoke tests may use operator-controlled addresses and sandbox or test mail routing.

```powershell
$env:DEK_DB_TARGET = 'test'
npm run db:status
npm run db:migrate
npm run db:status
npm run db:sql -- "select has_function_privilege('service_role', 'api.svc_auth_code_claim_fallback(uuid)', 'EXECUTE') as service_can_claim, has_function_privilege('anon', 'api.svc_auth_code_claim_fallback(uuid)', 'EXECUTE') as anon_can_claim, has_function_privilege('authenticated', 'api.svc_auth_code_claim_fallback(uuid)', 'EXECUTE') as users_can_claim"
```

3. After approval, apply the additive migration in a quiet auth window. Let ongoing login attempts drain before applying. Check for `0932` applied and the fallback grants returning `true, false, false`. If the migration hits its lock timeout, check active transactions and retry in a quiet window. Deploy `auth-code` first and then `auth-email` from the same revision. The normal bundler includes `_shared`. Use existing private project configuration for the deploy tools.

```powershell
$env:DEK_DB_TARGET = 'production'
npm run db:status
npm run db:migrate
npm run db:status
npm run db:sql -- "select has_function_privilege('service_role', 'api.svc_auth_code_claim_fallback(uuid)', 'EXECUTE') as service_can_claim, has_function_privilege('anon', 'api.svc_auth_code_claim_fallback(uuid)', 'EXECUTE') as anon_can_claim, has_function_privilege('authenticated', 'api.svc_auth_code_claim_fallback(uuid)', 'EXECUTE') as users_can_claim"
node tools/deploy-fn.mjs auth-code auth-email
```

4. Use authorized operator-controlled accounts to smoke Arc and Dek code request and verify, plus the signed email-change hook. Check one provider receipt per issuance, branding in each message, decoy response shape, and no email from an unsigned hook. Review private `auth_code` events for issue latency, delivery state, and verification. Join pending jobs to Mailer status by job ID or issuance UUID and count later provider receipts. Use test fixtures for timeout, suppression and failover injection. Pause the release if the smoke fails.
5. Publish the Dek web build after the Edge smoke passes. Verify the published version and the web sign-in recovery flow.

```powershell
node tools/deploy-web.mjs
```

## L3. Rollback

For a web or Edge regression, redeploy the captured pre-release revision using a separate clean worktree. The parent of this change at build time was `407a86a`. Check the approved live revision before release and use its SHA if it differs. The original Edge Function can still call both migrated RPC signatures. Keep `0932` applied for this rollback.

```powershell
$dekRollbackSha = '407a86a'
$dekRollbackDir = Join-Path $env:TEMP ('dek-auth-rollback-' + $dekRollbackSha)
git worktree add --detach $dekRollbackDir $dekRollbackSha
Push-Location $dekRollbackDir
npm ci
npx supabase functions deploy auth-code --project-ref nxljuctnauhgzekvmftp --no-verify-jwt --yes
npx supabase functions deploy auth-email --project-ref nxljuctnauhgzekvmftp --no-verify-jwt --yes
node tools/deploy-web.mjs
Pop-Location
```

Check each command before proceeding. Use the same smoke and deployed-version checks as for the release. If the database functions themselves cause a regression, roll back Edge first. Prepare a new reviewed migration containing the previous issue and verify definitions from the applied `0910_auth_code_hardening.sql`. Retain issuance columns, slot history, and the migration ledger. Test that new migration on the test branch with the previous Edge bundle and run `npm run db:migrate` under `DEK_DB_TARGET=production` after separate approval. If later reintroducing the scoped functions after a database rollback, reseed the slot history from the then-current preceding hour in that rollout.

## Cloud login monitor release order

1. Run `node --test supabase/tests/plat-functions.test.mjs`. Run the monitor migration rehearsal and compare the migration hash with the source copy in `ops-auth01`. The login fixtures use synthetic data and test a 10-second monitor fetch. The producer records only `kind`, `id` and `at` and schedules collection after the response. It retries one transient failure within the same 1.5-second budget. Events can be lost during a longer outage or an Edge restart because the retry is in memory.
2. Keep the monitor Worker disarmed. Verify the expected database and the hosted `dek_meta.migrations` ledger through the approved read-only connection. Confirm `0932_auth_code_concurrency.sql` is applied and `0933` is free or already recorded with the reviewed checksum. This build checked the migration order on disk. If the slot was taken, use the next free number and compare the SQL bytes again. Apply the migration through the approved Dek `tools/db.mjs migrate` release path. Confirm the ledger entry and `ops-auth-health` cron registration. The cron only publishes once its three snapshot Vault values from the monitor release notes are present.
3. Confirm the disarmed Worker accepts authenticated `POST /auth-event`. Set `OPS_AUTH_MONITOR_URL` to the Worker HTTPS origin and provision `OPS_AUTH_EVENT_TOKEN` with the same value on the Worker and project Edge Functions. Deploy `auth-code` then `auth-email` from the reviewed revision. For an approved eligible login, confirm the UUID matches the Mailer `sourceRecord`. Rehearse queued, accepted, terminal queue failure and database timeout with controlled fixtures. Confirm a decoy emits zero events and a signed email-change hook emits Mailer events with its own UUID per message. Configure and verify the separate Mailer delivery and complaint feed using the monitor release notes before arming.
4. If the producer needs to be disabled, remove the Edge `OPS_AUTH_MONITOR_URL` setting. Keep the Worker disarmed while investigating. The snapshot has its separate Vault configuration.
