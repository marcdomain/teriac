# Changelog

Each version ships the CLI on npm (`@marcdomain/teriac`) and teriac server's image (`ghcr.io/marcdomain/teriac-server`) and Helm chart (`oci://ghcr.io/marcdomain/charts/teriac-server`).

## 0.4.2 (2026-12-27)

- **Security, upgrade the server:**
  - The image uses Node 26.15.1, which fixes CVE-2026-143945 (critical: memory corruption in `JSON.parse`). Running from source needs Node 26.15.1 or newer.
  - rclone 1.76.1 (backups), built with a Go version without its December CVEs.
  - A malformed request path could stop the server without signing in. It now gets a 400.
  - The sign-in limit per address can no longer be dodged with a made-up `X-Forwarded-For`, its memory use is capped, and only failed attempts count towards it. Behind two proxies (a CDN and an ingress), set `TERIAC_TRUSTED_PROXIES=2` (chart: `config.trustedProxies`).
- **Two Grafana dashboards and 27 alert rules**, ready to use or build on, for Prometheus or Mimir: teriac server, and projects with filters for repo, project, person, resource type and more. [Files and pictures](https://github.com/marcdomain/teriac/tree/main/charts/teriac-server/monitoring). Chart: `grafanaDashboard.enabled`, `prometheusRule.enabled`.
- **Many more Prometheus metrics** for Grafana dashboards and alerts: run, queue and delivery time histograms, resource changes, risk, policy, drift, locks, GitHub rate limits, AI tokens, HTTP, disk and more. [Full list](https://github.com/marcdomain/teriac/blob/main/packages/server/README.md#prometheus-metrics)
  - `TERIAC_METRICS_PROJECTS` (chart: `metrics.projects`) adds series per project, and `TERIAC_METRICS_USERS` (chart: `metrics.users`) who ran it; `TERIAC_METRICS_TOKEN` (chart: `metrics.existingSecret`) protects `/metrics`. All are off by default.
  - `teriac_run_seconds` is now a histogram; its `_sum` and `_count` series are unchanged.
- An apply cut short by a restart now keeps other PRs from applying that project until its PR merges or closes, and needs a new plan.
- teriac's copies of its own PR comments are dropped 30 days after the PR closes, so the database and backups stay smaller.
- Accented and other multi-byte characters are no longer garbled when Terraform's output arrives in pieces.
- Another app's cookie on the same domain no longer breaks dashboard sign-in.

## 0.4.1 (2026-12-01)

- New settings, off by default (nothing changes until you set them):
  - `autoplan_ignore: [globs]`: changes to these files never start an automatic plan; the PR's other files still do.
  - `autoplan: false` on a project rule: that project plans only on `teriac plan -p`.
  - `lock: apply`: plans don't take the project's lock, so several PRs can plan the same project; applies still take it. The default, `lock: plan_and_apply`, works as before.
- **An applied change can't be undone by another PR:** while a PR's apply isn't merged, no other PR can apply that project, whatever the lock (even after a dashboard unlock); once it merges, a branch without it can't apply until it's updated (or with `checkout: merge`).
- An out-of-date plan is refused: if another PR applied the project after the plan was made, teriac asks for a new plan.
- `unlock_after_apply` is deprecated: it still works, but other PRs wait for the merge to apply anyway. Use `lock: apply` to let them plan.

## 0.4.0 (2026-11-30)

- **Cloud roles per project:** each plan and apply gets short-lived credentials for the role you set in repos.yaml. Plans can use a read-only role and applies a write role, or one role for both, on AWS, Google Cloud or Azure. The server no longer needs long-lived cloud keys.
  ```yaml
  cloud:
    aws: { plan_role: "arn:aws:iam::111111111111:role/teriac-plan", apply_role: "arn:aws:iam::111111111111:role/teriac-apply" }
  ```
  Needs teriac on an https URL, with `/.well-known/` reachable by your cloud. [Setup](https://github.com/marcdomain/teriac/blob/main/packages/server/README.md#cloud-roles-per-project)

## 0.3.3 (2026-11-28)

- `teriac adopt` carries on when the AI request fails, using Terraform's own generated code (the PR says so).
- `teriac adopt` names a resource Terraform couldn't read, with Terraform's error.
- A GitHub App without Contents: Read & write now gets a clear message when teriac tries to open an adopt or drift-fix PR.
- teriac plans the PRs it opens itself (adopt, drift fix), until someone else pushes to them.
- Import-only plans show "1 to import" instead of "outputs".

## 0.3.2 (2026-11-28)

- **`teriac adopt`** brings resources made by hand under Terraform:
  ```
  teriac adopt -p live/prod aws_s3_bucket acme-logs aws_iam_role.deploy deploy-bot
  ```
  teriac opens a PR with `import` blocks and the resources' code, planned against the real resources first. A PR opens only if the plan imports everything and deletes or replaces nothing. Admins can also start it from the dashboard's Projects page or `POST /api/adopt`.
- New AI feature `import`: Claude rewrites Terraform's generated code the way a person would write it.
- New permission `adopt` (defaults to whoever may `import`). Needs Terraform 1.5+ or OpenTofu 1.6+, and Contents: Read & write on the GitHub App.

## 0.3.1 (2026-11-25)

- AI code review: suggested fixes must remove the problem completely, and comments are no longer cut short.
- `teriac explain` reviews plans the same way as the server.
- The Guardrails page no longer refreshes over an AI policy draft in progress.

## 0.3.0 (2026-11-25)

**AI help from Claude**, off until you set a provider: Anthropic, Amazon Bedrock, Google Vertex AI or Microsoft Foundry (`ai.provider` in the chart, `TERIAC_AI_PROVIDER`).

- **Plan review:** a short summary of each plan and risks the rules miss. It can raise a plan's risk, never lower it.
- **Code review:** inline comments on a PR's Terraform changes, with one-click suggested fixes.
- **Failed plans and applies:** the cause and a fix, as a suggested change.
- **Drift-fix PRs:** whether a change made outside Terraform should be kept or reverted.
- **`teriac ask: <question>`** on PRs, and **Ask about this run** on the dashboard.
- **Policy drafts** from plain English, checked against their own tests.
- **CLI:** `teriac explain` and `teriac fix`.
- On or off per repo and per project, with its own model, effort and review timing (`ai:` in repos.yaml).
- The AI only writes text: it can't plan, apply, approve or change settings, and secrets are removed before anything is sent.

## 0.2.5 (2026-11-15)

- Restarts, rollouts and node drains no longer lose running or queued work.
- Metrics per repo, and where time goes before a change ships.
- Unlocking from the dashboard checks the `unlock` permission.

## 0.2.4 (2026-11-15)

- Sign in to the dashboard with GitHub; each person sees only their own repos.
- Pause and resume all applies from the dashboard.
- `POST /api/commands`: run plan, apply, unlock or cancel from outside GitHub.
- Rotate the GitHub App key without a restart, with reminders.
- A saved plan can be applied only once.

## 0.2.3 (2026-11-15)

- Live output of running plans and applies on the dashboard.
- Terragrunt output reads like Terraform's.
- Fixed ways secrets could leak into output; plans are deleted on unlock.

## 0.2.2 (2026-11-13)

- Private Terraform modules over `git::https` work, using a read-only GitHub App token.
