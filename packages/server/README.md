# teriac server

Pull request automation for **Terraform, OpenTofu and Terragrunt**, self-hosted with Docker or
the [Helm chart](../../charts/teriac-server/README.md).

On every push it does three things:
1. Finds the affected projects with no config needed.
2. Plans each one with the exact tool version it pins.
3. Posts the plan as a new comment, showing the exact command to apply each project, plus a check run per project with an **Apply** button.

Every action goes through per-project permissions and required approvers taken from your Git
platform's users and teams. Scheduled drift checks post to Slack, Teams, Discord, Google Chat or
any webhook, and tag who last changed each resource.

## Quick start

```sh
docker run -p 8080:8080 -v teriac-data:/data --stop-timeout 3600 \
  -e TERIAC_GITHUB_APP_ID=123456 \
  -e TERIAC_GITHUB_PRIVATE_KEY_FILE=/run/secrets/app.pem \
  -e TERIAC_GITHUB_WEBHOOK_SECRET_FILE=/run/secrets/webhook \
  -e TERIAC_REPO_ALLOWLIST='github.com/acme/*' \
  ghcr.io/marcdomain/teriac-server
```

`--stop-timeout` lets `docker stop` wait for running plans and applies (Docker's default is 10
seconds); see [Restarts and upgrades](#restarts-and-upgrades).

Set up the GitHub App like this:
- **Webhook URL:** `https://<host>/events/github`
- **Events:** pull request, issue comment, check run
- **Permissions** (Settings → Developer settings → GitHub Apps → your App → Permissions and events):

  | Permission | Access | What teriac uses it for |
  |---|---|---|
  | Repository → **Checks** | Read & write | A check run per plan, the **Apply** button, and code annotations on risky lines |
  | Repository → **Contents** | Read | Cloning the PR, reading `teriac.yaml` and `CODEOWNERS`, comparing the branch with its base (out-of-date warnings, keeping approvals after a rebase) |
  | | Read & write | Only for drift fix PRs (`fix_pr: true`: pushing the fix branch) and `automerge` (merging the PR, deleting its branch) |
  | Repository → **Issues** | Read & write | Posting and editing comments, and the 👀 reaction on commands (PR comments use the Issues API) |
  | Repository → **Pull requests** | Read & write | Changed files, reviews and approvals, mergeable state, and opening drift fix PRs |
  | Repository → **Metadata** | Read | Required by GitHub for every App |
  | Organization → **Members** | Read | `team:` rules: approvers, permissions, `override` lists and emergency-access grantors |

  Nothing else is needed: no Administration, Workflows, Secrets or Actions access. After changing
  permissions, an org owner must accept them under the org's *Installed GitHub Apps*, or the App
  keeps the old ones.
- **Logo:** upload [`brand/teriac-avatar.png`](../../brand/teriac-avatar.png) under *Display information*.
  Without a logo, GitHub shows the App owner's picture on teriac's comments.

## PR commands

| Comment | Does |
|---|---|
| `teriac plan` | Plan every project this PR changes |
| `teriac plan -p <project>` | Plan one project. `-d <dir>` and `-w <workspace>` also work |
| `teriac plan -p <project> -t <address>` | Plan only some resources; repeat `-t` for more |
| `teriac plan --destroy` | Plan a destroy |
| `teriac plan -p <project> --replace <address>` | Plan replacing a resource |
| `teriac plan -p <project> --refresh-only` | Plan updating the state to match what's deployed |
| `teriac plan -p <project> -- -var=env=prod` | Pass plan flags (off unless the repo sets `allow_extra_args: true`). Allowed: `-var`, `-var-file`, `-target`, `-replace`, `-refresh`, `-refresh-only`, `-destroy`, `-parallelism`, `-lock-timeout`, `-compact-warnings`. A `-var-file` must be a file inside the repo (checked on disk, symlinks included) |
| `teriac apply` | Apply every ready project (can be turned off, see below) |
| `teriac apply -p <project>` | Apply one project. The Apply button does the same |
| `teriac unlock` | Release this PR's locks and delete its saved plans and live output (`-p <project>` for one). Closing or merging the PR does the same |
| `teriac cancel` | Stop this PR's running plans and drop its queued work. The PR author, or anyone with write access or more |
| `teriac review` | AI review of the latest plans and code, when [AI help](#ai-help) is on (`-p <project>` for one). Reuses the saved plan; plan review first, then inline code review. Needs `plan` on the project |
| `teriac ask: <question>` | An AI answer about this PR's plans and code, when [AI help](#ai-help) is on. Needs `plan` on a project |
| `teriac adopt -p <project> <type> <id>...` | Open a PR that brings resources made by hand under Terraform: `import` blocks plus their code, planned against the real resources first. See [Bringing existing resources under Terraform](#bringing-existing-resources-under-terraform). Needs `adopt` |

`-p` and `-d` take a name or a glob: `teriac plan -p 'live/prod/*'`. A repo that applies one
project at a time refuses an apply whose glob matches more than one.

Apply always uses the saved plan, so what runs is exactly what was reviewed. A plan is applied
once: after an apply, successful or not, its plan file is deleted, and applying again needs a
new `teriac plan`.

**Terraform commands** run on one project (`-p <project>`):

| Comment | Needs |
|---|---|
| `teriac validate`, `providers`, `fmt`, `state list [address]` | `plan` |
| `teriac state show <address>`, `show`, `output [name]` | `state_read` |
| `teriac import <address> <id>`, `taint <address>`, `untaint <address>` | `state_write` and approvals |
| `teriac state rm <address>...`, `state mv <from> <to>`, `force-unlock <lock-id>` | `state_remove` and approvals |

Commands that edit the state directly take the project's lock, are audited, and plan the
project again. Only these commands run, and arguments are checked, so nothing else (such as `console` or
`-chdir`) can be passed through. Turn direct state edits off for a repo with
`allow_state_changes: false`.

Values Terraform marks as sensitive stay hidden in every command. `teriac output <name>` shows
`(sensitive value)` for sensitive outputs (plain `terraform output <name>` would print them), and
`state show` and `show` hide sensitive values wherever they appear, including where a resource
copied one into an attribute Terraform doesn't mark.

## Settings

| Env var | Default | |
|---|---|---|
| `TERIAC_REQUIRE_APPLY_PROJECT` | `false` | `true` turns off a bare `teriac apply`; people must apply one project at a time with `-p` |
| `TERIAC_REPO_ALLOWLIST` | | Allowed repos, e.g. `github.com/acme/*` (or list them in `repos.yaml`) |
| `TERIAC_REPOS_CONFIG` | `/data/repos.yaml` | Rules, approvers, channels, drift schedules |
| `TERIAC_ACK_REACTION` | `eyes` | Reaction on a command teriac picked up: `eyes`, `rocket`, `+1`, `heart`, `hooray`, `laugh`, `confused`, `-1` or `none`. Per repo: `ack_reaction` |
| `TERIAC_PROGRESS_REPLY` | `false` | Off: each result is posted once, as a new comment, and never edited (👀 shows it was picked up). On: a spinning "Running…" reply that is edited into the result. Needs a public https `TERIAC_PUBLIC_URL`; skipped otherwise. Per repo: `progress_reply` |
| `TERIAC_COMMENT_MODE` | `new` | `new`: each plan and apply gets its own comment under the command. `update`: one comment at the top, edited in place. Per repo: `comment_mode` |
| `TERIAC_PARALLELISM` | `4` | Plans and applies running at once, across all PRs |
| `TERIAC_PR_PARALLELISM` | parallelism − 1 | One PR's share, so other PRs always get a slot. Freed slots go to the PR with the fewest runs going |
| `TERIAC_DEFAULT_VERSION` | `latest` | Tool version when a project pins none |
| `TERIAC_PREINSTALL` | | Warm the cache, e.g. `terraform@1.9.8,tofu@1.8.5` |
| `GITHUB_TOKEN` | | Optional: teriac uses its GitHub App automatically. Set it on servers without a github.com App (GitLab, Bitbucket, GitHub Enterprise) to download OpenTofu and Terragrunt as a signed-in user. Needs no permissions |
| `TERIAC_GITHUB_MIRROR` / `TERIAC_HASHICORP_MIRROR` | | Download OpenTofu/Terragrunt and Terraform from your own mirror (Artifactory, Nexus) instead of GitHub and HashiCorp |
| `TERIAC_DRIFT` | `true` | Run drift schedules |
| `TERIAC_SESSION_SECRET` | random | Signs dashboard sessions (32+ characters). Set it, or sessions end on restart |
| `TERIAC_API_TOKEN` | | Admin token for automation and `/api` |
| `TERIAC_DATA_DIR` | `/data` | Database, plans, checkouts and downloaded tools |
| `TERIAC_PORT` | `8080` | HTTP port |
| `TERIAC_PUBLIC_URL` | `http://localhost:<port>` | The address people and GitHub use, for links and the dashboard. With a public `https` address, PR comments show round profile pictures, served by teriac at `/avatars/round/…` (public, and only for your GitHub host); otherwise GitHub's square ones |
| `TERIAC_GITHUB_API_URL` | `https://api.github.com` | GitHub Enterprise Server: `https://<host>/api/v3` |
| `TERIAC_RUN_TIMEOUT_SECONDS` | `3600` | Longest one Terraform command may run |
| `TERIAC_LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` |
| `TERIAC_SESSION_HOURS` | `12` | How long a dashboard sign-in lasts |
| `TERIAC_MODULE_AUTH` | `true` | A read-only App token for Terraform's `git::https://` module downloads; see [Module sources](#settings) |
| `TERIAC_VERIFY_SIGNATURES` | `true` | Check the vendor's signature on downloaded Terraform, OpenTofu and Terragrunt. `false` for mirrors that don't copy `.sig` files |
| `TERIAC_BACKUP_ENABLED` | `false` | Scheduled database backups; see [Backups](#backups) for the `TERIAC_BACKUP_*` settings |
| `TERIAC_REDELIVER_MISSED` | `true` | After a restart, ask GitHub to resend webhooks that failed while teriac was down; see [Restarts and upgrades](#restarts-and-upgrades) |
| `TERIAC_REDELIVER_WINDOW_MINUTES` | `60` | Only resend webhooks this recent |
| `TERIAC_LOG_RETENTION_DAYS` | | Clear run logs this many days after a PR's last apply. Summaries, metrics and PR comments stay. Per repo: `log_retention_days` |
| `TERIAC_TRUSTED_PROXIES` | `1` | Proxies in front of teriac, so the sign-in limit counts the real address: `1` for an ingress, `2` for a CDN and an ingress, `0` for none |
| `TERIAC_METRICS_PROJECTS` | `false` | Series per repo and project on `/metrics` |
| `TERIAC_METRICS_USERS` | `false` | Those series also say who ran it (turns them on) |
| `TERIAC_METRICS_TOKEN` or `_FILE` | | `/metrics` then needs this bearer token |
| `TERIAC_GITHUB_CLIENT_ID` | | The App's client ID: names the App when teriac signs in to GitHub, and enables "Sign in with GitHub" with the secret below |
| `TERIAC_GITHUB_CLIENT_SECRET` | | Turns on "Sign in with GitHub" for the dashboard; see [Dashboard](#dashboard) |
| `TERIAC_GITHUB_PRIVATE_KEY_NEXT`, `TERIAC_GITHUB_WEBHOOK_SECRET_NEXT` | | A new App key or webhook secret during a rotation; see [Rotating the GitHub App key](#rotating-the-github-app-key) |

`TERIAC_*` values are never passed to Terraform. Each secret can also be read from a file:
`<NAME>_FILE` (for example `TERIAC_SESSION_SECRET_FILE`).

**Module sources.** Use `git::https://` module sources (the image has no SSH client). Private
modules work with no setup: for each plan, apply and drift check, teriac asks the GitHub App for
a token that can **only read code** (`contents: read`) and gives it to git as a header for your
GitHub host. It never touches disk and lasts an hour. Terraform runs the PR's code, so it never
gets the App's full token. The token reaches every repo the App is installed on, so anyone who can
open a PR could read those repos during a plan; install the App only where that's fine, or set
`TERIAC_MODULE_AUTH=false` (Helm: `config.moduleAuth: false`). To use your own credentials
instead, set `GIT_CONFIG_*` with `extraEnv` (for example `GIT_CONFIG_COUNT=1`,
`GIT_CONFIG_KEY_0=url.https://x-access-token:<token>@github.com/.insteadOf`,
`GIT_CONFIG_VALUE_0=https://github.com/`); teriac then leaves git's settings alone.

Terraform, scanners and scripts get the PR's details instead: `TERIAC_REPO`, `TERIAC_PR_NUMBER`,
`TERIAC_HEAD_SHA`, `TERIAC_PROJECT`, `TERIAC_WORKSPACE` and `TERIAC_USER` (who ran the command).
Drift checks set `TERIAC_REPO`, `TERIAC_BRANCH`, `TERIAC_PROJECT` and `TERIAC_WORKSPACE`.

## Rules: `repos.yaml`

```yaml
repos:
  - id: github.com/acme/*
    require_apply_project: true          # same as the env var, per repo
    apply_requirements: [mergeable]
    projects:
      - match: prod/**
        permissions:
          apply: [team:platform-admins]  # read|write|maintain|admin, team:x, user:x, codeowners, anyone
          apply_destroy: [admin]         # plans that delete or replace
          state_read: [team:platform]    # state show, show, output (optional)
        approvals:
          - { from: team:platform-admins, count: 2 }
          - { from: team:security, count: 1 }
      - match: "**"
        approvals: [{ from: write, count: 1 }]
```

Defaults when no rule applies:

| Permission | Covers | Default | Not set for a project? Uses |
|---|---|---|---|
| `plan` | plans, `validate`, `providers`, `fmt`, `state list` | write | |
| `apply` | applies | write | |
| `apply_destroy` | applies that delete or replace | maintain | |
| `unlock` | releasing another PR's lock from the dashboard (`teriac unlock` in a PR only releases that PR's own locks: its author or anyone who may plan) | maintain | |
| `state_read` | `state show`, `show`, `output` | write | `plan` |
| `state_write` | `import`, `taint`, `untaint`, `adopt` | write | `apply` |
| `state_remove` | `state rm`, `state mv`, `force-unlock` | maintain | `apply_destroy` |

The last three cover the Terraform commands. When a project doesn't set them, they use the
rule they extend, so they're never looser: limit `apply_destroy` to admins and `state rm` is
admin-only too. Commands that edit the state directly (outside a plan and apply) also need the
project's approvals, like an apply.

Each command also has its own key, for exceptions: `state_list`, `state_show`, `show`, `output`,
`validate`, `providers`, `fmt`, `import`, `adopt` (uses `import` when not set), `taint`, `untaint`, `state_rm`, `state_mv`,
`force_unlock`. A command that isn't set uses its group; `[]` means nobody.

```yaml
permissions:
  state_remove: [admin]   # state rm, state mv, force-unlock: admins
  state_mv: [maintain]    # except state mv: maintainers too
  force_unlock: []        # and nobody may force-unlock
```

Each entry's `id` is one repo (`github.com/acme/infra`) or a glob (`github.com/acme/*`). A repo uses
only the first entry that matches; entries don't combine, so list exact repos before globs and give
each everything it needs. Drift schedules need an exact repo.

Only approvals of the current commit count, and the author's own approval never counts. Each
project needs only its own approvals.

A repo's `teriac.yaml` can name projects, pin versions, and add stricter rules, but never looser
ones. It's read from the base branch, so a PR can't change its own rules.

### More repo settings

```yaml
repos:
  - id: github.com/acme/infra
    allow_fork_prs: false        # default: PRs from forks are refused (they'd run outside code with your credentials)
    checkout: merge              # plan the PR merged into its base branch; default "branch" (the PR's own commit)
    automerge: { method: squash, delete_branch: true }   # or true (merge commit)
    lock: plan_and_apply         # default: plans and applies take the project's lock; "apply": only applies do
    autoplan_ignore: ["common/**", "**/*.md"]            # changes here never start an automatic plan
    notify_applies: [infra-alerts]                       # every apply here, done or failed
    log_retention_days: 30       # clear this repo's run logs 30 days after a PR's last apply
    remind_unmerged: { after_hours: 24, notify: [infra-alerts], comment: true }
    hooks:                       # server config only; a repo can't add hooks
      pre_plan:   [{ name: lint, run: "tflint" }]
      post_plan:  [{ name: scan, run: "checkov -f \"$PLAN_JSON\"" }]
      pre_apply:  [{ name: gate, run: "./scripts/change-window.sh" }]
      post_apply: [{ name: notify, run: "./scripts/announce.sh" }]
```

- **Fork PRs** are refused unless `allow_fork_prs: true`; teriac says so on the PR.
- **`checkout: merge`** plans GitHub's test merge of this exact commit into the base branch, so
  the plan includes what's on the base branch now. A PR with conflicts fails with a clear message.
- **`automerge`** (the App needs Contents: Read & write) merges the whole PR (all its files, not just applied projects) once every
  project with planned changes at the current commit is applied and nothing failed. Only that
  commit is merged: a newer push makes GitHub refuse it. Branch protection still applies; a
  refused merge is reported with GitHub's reason.
- **Merge and close** free a project's lock and delete its saved plan and live output; so do
  `teriac unlock` and an unlock from the dashboard. After an apply, the project stays locked to its
  PR until it merges or closes. (`unlock_after_apply` is deprecated: other PRs wait for the merge to
  apply anyway; use `lock: apply` to let them plan.)
- **An applied change can't be undone by another PR**, whatever `lock` says or a dashboard unlock
  did to the lock:
  - while a PR has applied a project and isn't merged, no other PR can apply that project or edit
    its state (a failed apply counts: it may have changed things);
  - once that PR merges, a PR whose branch doesn't include it can't apply the project until the
    branch is updated (not needed with `checkout: merge`, whose plan already includes it);
  - a PR closed without merging after an apply gets a note: the next apply from another PR will
    undo its changes.
- **`lock`.** By default (`plan_and_apply`) plans and applies take the project's lock, so only one PR at a time can plan and
  apply a project. A PR that changes a shared file can then lock many projects while it's reviewed.
  With `lock: apply`, plans take no lock: several PRs can plan the same project, and the lock is
  taken when one of them applies (and freed when it merges or closes). Pair it with
  `checkout: merge` (each plan includes the base branch's latest code) or `stale_base: block`, so a
  PR planned before another one merged can't undo it. A repo's `teriac.yaml` can ask for
  `lock: plan_and_apply`, never `lock: apply`.
- **Out-of-date plans are refused**, whatever `lock` says: if another PR applied the project after
  a plan was made, applying that plan is refused and teriac asks for a new plan.
- **`remind_unmerged`**: one reminder, mentioning whoever applied, when a PR is applied but still
  open after `after_hours`. `comment: false` sends it to chat only.
- **`hooks`** run with `sh` in the project folder, and their output goes to the log and live view.
  `post_plan` hooks get `PLAN_FILE` and `PLAN_JSON`. A failing `pre_plan`, `post_plan` or
  `pre_apply` hook fails the run (the plan can't be applied); a failing `post_apply` hook is
  reported, and the apply stands.

**Pause all applies** (an emergency stop, for incidents; planned windows belong in
[change freezes](#change-freezes-and-protected-resources)): admins pause and resume from the
dashboard's Guardrails page, or with `POST /api/applies/pause` (`{"reason": "…"}`) and
`POST /api/applies/resume`. While paused, every apply and state change in every repo is refused
with the reason; running applies finish and plans still run.

## What gets planned

teriac finds Terraform, OpenTofu and Terragrunt projects on its own and plans the ones a PR
affects. That includes changes to:
- the project's own files;
- modules it uses, and the modules those use;
- Terragrunt includes (such as `_envcommon`), `dependency` units, `read_terragrunt_config(...)`,
  `file(...)`, and hook scripts;
- parent `root.hcl`, `env.hcl` and version pins.

Paths built with Terragrunt functions (`get_repo_root()`, `get_terragrunt_dir()`,
`find_in_parent_folders()`) and with locals are resolved too.

**Watch extra files.** For a file no config mentions, such as source code that a build step
packages, add a watch. Globs work, a folder means everything inside it, and watches add to
automatic detection; they never replace it.

```hcl
# teriac:watch /lambda/orders/**/*.py scripts/build.sh      ← in any .tf, .tofu or .hcl file

locals {                                                ← Terragrunt, with its functions
  teriac_watch = ["${get_repo_root()}/schemas/*.json"]
}
```

```yaml
# teriac.yaml
projects:
  - dir: stacks/orders
    watch: ["/lambda/orders/**"]
```

Paths are relative to the project folder; a leading `/` means the repo root.

**Plan only when asked.** Automatic plans are on by default. To keep a project or a file from
starting them (a project that's slow or costly to plan, or a shared file that every project
reads), turn them off; `teriac plan -p <project>` still plans it.

```yaml
# repos.yaml
repos:
  - id: github.com/acme/infra
    autoplan_ignore: ["common/tags.tf", "docs/**"]   # changes here never start a plan
    projects:
      - match: live/prod/**
        autoplan: false                              # these projects plan only on request
```

Ignored files are left out when teriac works out what a PR affects; the PR's other files still
count. A PR changing `common/tags.tf` and `live/dev/app/main.tf` plans `live/dev/app` (whose plan
includes the new `common/tags.tf`), not every project that uses `common/tags.tf`.

In a repo's `teriac.yaml`, `autoplan_ignore` (top level) adds to the server's list, and
`autoplan: false` goes on a project. `autoplan: false` on a repo entry turns automatic plans off
for the whole repo.

## Terragrunt dependencies

teriac never applies a dependency for you, and never applies a plan built on wrong outputs:
- **Mock outputs.** A unit planned with a dependency's `mock_outputs` (because the dependency
  isn't applied yet) is flagged in the PR and can't be applied, not even with `--override`.
  teriac tells you to apply the dependency first: `teriac apply -p live/prod/vpc`.
- **Re-plans.** When you apply a dependency, teriac re-plans the units that depend on it with the
  real outputs. That's a plan only, for you to review and apply.
- **Outdated plans.** A plan made before one of its dependencies was applied is refused with
  "re-plan first".
- **Order.** Several units applied in one command go in dependency order, and independent ones
  run in parallel.

**Plain Terraform and OpenTofu** have no dependency blocks, so declare the order in `teriac.yaml`:

```yaml
projects:
  - dir: network
  - dir: app
    depends_on: [network]     # names or dirs
```

Then `app` is planned whenever `network` changes, applied after it in the same command, skipped if
`network` fails to apply, and re-planned after `network` is applied (for you to review). teriac
doesn't pass outputs between them: `app` reads `network`'s values itself, for example with a
`terraform_remote_state` data source. This is not Terraform's own `depends_on`, which orders
resources inside one project.

## Policy checks

Rules run on every plan. In `audit` mode they report; in `enforce` mode they also block apply.
Only people in `override` can apply anyway, with `teriac apply -p <project> --override`. That is
audited.

```yaml
policies:                     # in repos.yaml (server side, so a PR can't change them)
  mode: enforce               # off | audit | enforce (a repo entry can make it stricter, not looser)
  override: [team:security]
  rules:
    - name: no-public-s3
      resource: aws_s3_bucket_acl
      deny_if: { attribute: acl, in: [public-read, public-read-write] }
    - name: rds-encrypted
      resource: aws_db_instance
      require: { attribute: storage_encrypted, equals: true }
    - name: no-prod-destroy
      projects: ["prod/**"]
      actions: [delete, replace]
      message: Destroying in prod needs a security override
  builtin: [security]         # ready-made AWS security rules (below)
  disable: [aws-kms-rotation-off]   # turn single built-in rules off
  commands:                   # any scanner; non-zero exit = finding
    - name: checkov
      run: [checkov, -f, "{plan_json}", --framework, terraform_plan, --compact, --quiet]
```

**Rule fields:**
- `resource`: a glob on the resource type.
- `actions`: `create`, `update`, `replace` or `delete`.
- `projects`: globs on the project.
- `deny_if`: a finding when the condition is true.
- `require`: a finding when the condition is false.
- Neither: the change itself is a finding.

**Conditions** check an `attribute` path with `equals`, `in`, `matches` (a regex) or `exists`.
Values only known after apply are skipped.

Findings appear in the PR comment, the check run and the dashboard's **Audit → Policy findings**
tab.

**Built-in security rules** (`builtin: [security]`): they report like any other rule, so `mode`,
`--override` and the findings tab all apply.

| Rule | Flags |
|---|---|
| `aws-s3-public-acl` | bucket ACLs `public-read`, `public-read-write`, `authenticated-read` |
| `aws-s3-public-access-block-off` | a public access block with any setting turned off |
| `aws-s3-public-policy` | a bucket policy allowing `"Principal": "*"` without a condition |
| `aws-security-group-open-ingress` | ingress from `0.0.0.0/0` or `::/0` on anything but ports 80 and 443 |
| `aws-storage-unencrypted` | RDS, Aurora, DocumentDB, Neptune, EBS, EFS, ElastiCache or Redshift without encryption |
| `aws-iam-wildcard` | an IAM policy allowing `"Action": "*"` on `"Resource": "*"` |
| `aws-database-public` | a publicly accessible database |
| `aws-deletion-protection-off` | deletion protection turned off on a database, table or load balancer |
| `aws-kms-key-deleted` | a KMS key destroyed or replaced |
| `aws-kms-rotation-off` | a symmetric KMS key without rotation |
| `aws-audit-or-backup-removed` | CloudTrail, AWS Config, GuardDuty or a backup vault or plan deleted, or CloudTrail logging off |
| `aws-eks-public-endpoint` | an EKS API endpoint open to the whole internet |

## Two-person rule

`two_person_rule: true` on a repo, or on a project rule in `repos.yaml`, means the PR's author
can't apply it; someone else with apply rights must.

## Approvals, rebases and out-of-date branches

```yaml
repos:
  - id: github.com/acme/*
    reapprove_on_change: true      # default true: a code change needs a fresh approval
    keep_approval_on_rebase: true  # default false: a rebase or "Update branch" keeps approvals
    stale_base: warn               # off | warn (default) | block
    verify_plan: true              # default true: apply only the exact plan file reviewed
```

- **Rebases.** teriac fingerprints the PR's own changes: the files it changes and their exact
  contents, compared with where the branch left the base. When an approval was given on an earlier
  commit and the fingerprint is the same now, only the base moved, so the approval still counts.
  The comment says whose approval was kept. A rebase where conflicts were resolved changes the
  fingerprint and needs a new approval. When teriac can't compare (for example, more than 300
  files changed), it asks for a new approval.
- **Out-of-date branches.** At plan and apply, teriac checks whether the base branch changed any
  file a project uses (its folder, local modules, Terragrunt dependencies, watched files) since the
  PR branched. Applying such a branch could undo those changes. `warn` shows the commits on the PR
  and in the apply reply; `block` refuses the apply until the branch is updated.
- **Reviewed plan only.** The plan file's SHA-256 is saved when it's made and checked again before
  apply. A changed or missing file is refused, audited, and must be planned again.

A repo's `teriac.yaml` can make these stricter (`reapprove_on_change: true`,
`keep_approval_on_rebase: false`, a stricter `stale_base`), never looser.

## Risk score

Every plan with changes gets a risk level, from fixed rules, so the same plan always gets the
same score. With [AI help](#ai-help) on, the AI review's findings can raise it further (never lower it);
those reasons start with "AI review:". The PR comment's Risk column shows the level, or **None** when nothing risky was found;
the reasons are in each project's dropdown and on its check run.

| Raises the level to | When the plan |
|---|---|
| Critical | destroys or replaces a stateful resource (database, bucket, KMS key, DNS zone, cluster, volume…) in production |
| High | does that outside production; destroys anything in production; changes access (IAM, roles, policies) in production; changes more than 100 resources (`size_limits.high`); has high or critical policy findings |
| Medium | destroys anything elsewhere; changes access or network resources; changes more than 25 resources (`size_limits.medium`); has medium findings; changes production at all |
| None | anything else |

```yaml
risk:                                   # in repos.yaml (server-wide or per repo)
  production: ["prod/**", "live/prod/**"]   # default: folders named prod, production or prd
  stateful_types: ["mongodbatlas_cluster", "snowflake_database", "confluent_kafka_*"]  # added to the built-in list
  size_limits: { medium: 25, high: 100 }    # changed resources that make a plan medium / high
  extra_approval:
    high: { from: team:sre, count: 1 }      # high and critical need one SRE approval
    critical: { from: team:sre, count: 2 }
```

What counts as stateful (built in): databases and clusters (RDS, Aurora, DynamoDB, Cloud SQL, Cosmos DB,
Redis, OpenSearch, Kafka…), storage (S3, GCS, Azure storage, EBS, EFS, disks), keys and secrets (KMS,
Key Vault, Secrets Manager), DNS zones, Kubernetes clusters, namespaces and volumes, backup vaults and
CloudTrail. `stateful_types` adds your own. Policy findings feed the score too, so a rule with
`severity: critical` makes a plan at least High.

**Server-wide and per repo.** `risk`, `freezes`, `protected`, `secret_scan` and `policies` can be set
at the top of `repos.yaml` (every repo) and in a repo's entry (that repo only):

- **Lists add up:** `freezes`, `protected`, `policies.rules`, `risk.stateful_types`.
- **Only stricter:** `secret_scan`, `policies.mode`, `risk.size_limits` (the server sets a minimum).
- **Anything else** set on the repo wins for that repo (`risk.production`, `risk.extra_approval`,
  `policies.override`).

A repo's own `teriac.yaml` is different: repo owners control it, so it can only tighten
(`reapprove_on_change`, `keep_approval_on_rebase`, `stale_base`, and its rules).

The check run also puts notes on the code: each resource block that will be destroyed or replaced,
and each policy finding, shows up on its line in the PR's **Files changed**.

## Cloud roles per project

Instead of giving the server one set of cloud keys for everything, give each project its own
roles: teriac signs a short-lived token for every run, and your cloud swaps it for the role you
chose for that project and that kind of run. Plans can get a read-only role and applies a write
role, so even a malicious PR whose plan runs code can't change anything, and a dev apply can never
reach prod's account. The server needs no long-lived cloud keys.

```yaml
# repos.yaml: at the top (every repo), on a repo entry, or on a project rule (most specific wins)
repos:
  - id: github.com/acme/infra
    projects:
      - match: live/prod/**
        cloud:
          aws: { plan_role: "arn:aws:iam::111111111111:role/teriac-plan", apply_role: "arn:aws:iam::111111111111:role/teriac-apply" }
      - match: live/dev/**
        cloud:
          aws: { role: "arn:aws:iam::222222222222:role/teriac" }      # one role for plans and applies
```

| Cloud | Settings |
|---|---|
| AWS | `role`, or `plan_role` and `apply_role` |
| Google Cloud | `audience` (the workload identity provider: `//iam.googleapis.com/projects/<number>/locations/global/workloadIdentityPools/<pool>/providers/<provider>`), and `service_account`, or `plan_service_account` and `apply_service_account` (none: the pool's own identity) |
| Azure | `tenant_id`, `subscription_id`, and `client_id`, or `plan_client_id` and `apply_client_id` |

Plans, drift checks, `teriac adopt` and the read-only Terraform commands (`state list`, `show`,
`output`, …) use the plan identity. Applies and the commands that edit the state (`import`,
`state rm`, …) use the apply identity, and teriac signs an apply token only after its own checks
pass: permissions, approvals, the lock, freezes and the reviewed plan. Each run's log starts with
the role it used. Roles are set only in the server's `repos.yaml`; `cloud` in a repo's
`teriac.yaml` is ignored, so a PR can't choose its own role.

**How it works.** teriac is an OpenID Connect issuer at its public URL. It publishes its public
keys at `/.well-known/openid-configuration` and `/.well-known/jwks.json` (these must be reachable
from the internet, and the URL must be https). Each token lasts 15 minutes, is renewed while a long
run lasts, and is deleted when the run ends. Its subject says exactly what the run is:

```
repo:acme/infra:project:live/prod:plan          # or :apply; a workspace other than default: live/prod@eu
```

Credentials already in the server's environment (`AWS_ACCESS_KEY_ID`, `AWS_PROFILE`,
`GOOGLE_CREDENTIALS`, `ARM_CLIENT_SECRET`, …) are removed for these runs, so they can't win over
the role. Terraform needs no changes: teriac sets `AWS_ROLE_ARN` and `AWS_WEB_IDENTITY_TOKEN_FILE`,
`GOOGLE_APPLICATION_CREDENTIALS`, or `ARM_USE_OIDC` and `ARM_OIDC_TOKEN_FILE_PATH`, which the
providers read. A provider's own `assume_role` still works on top.

**AWS setup.** Add teriac as an identity provider once (IAM → Identity providers → OpenID Connect,
URL `https://teriac.acme.dev`, audience `sts.amazonaws.com`), then trust it per role:

```json
{
  "Effect": "Allow",
  "Principal": { "Federated": "arn:aws:iam::111111111111:oidc-provider/teriac.acme.dev" },
  "Action": "sts:AssumeRoleWithWebIdentity",
  "Condition": { "StringEquals": {
    "teriac.acme.dev:aud": "sts.amazonaws.com",
    "teriac.acme.dev:sub": "repo:acme/infra:project:live/prod:plan"
  } }
}
```

The apply role's trust is the same with `:apply`. `StringLike` with `repo:acme/infra:project:live/*:plan`
covers several projects. Give the plan role what plans read: `ReadOnlyAccess` works, but it can read
data too (S3 objects, for example), so a narrower policy is better: describe and list for the
services you use, plus your state backend (read the state, and write the lock).

**Google Cloud.** Create a workload identity pool with an OIDC provider: issuer
`https://teriac.acme.dev`, attribute mapping `google.subject=assertion.sub`. Then let
`principal://iam.googleapis.com/projects/<number>/locations/global/workloadIdentityPools/<pool>/subject/repo:acme/infra:project:live/prod:plan`
impersonate the plan service account (`roles/iam.workloadIdentityUser`), and the `:apply` subject
the apply one.

**Azure.** On the app registration or managed identity, add a federated credential: issuer
`https://teriac.acme.dev`, subject `repo:acme/infra:project:live/prod:plan` (or `:apply`), audience
`api://AzureADTokenExchange`.

**The signing key** is made on first use and kept on the volume (`token-signing-key.pem`). To use
your own, set `TERIAC_TOKEN_SIGNING_KEY` (or `_FILE`) to an RSA private key; in the chart,
`cloudRoles.signingKeySecret`. To rotate it, set the new key and put the old public key in
`TERIAC_TOKEN_SIGNING_KEY_PREVIOUS` (or `_FILE`; chart: `cloudRoles.previousKeySecret`) until runs
started before the switch have finished. Whoever has this key can sign apply tokens, so guard it
like the GitHub App key.

## AI help

Optional help from Claude, off until you choose a provider. It only advises: it can raise a plan's
risk, never lower it, and nothing it says approves or applies anything. Everything it writes is
labelled with the model's name.

| Feature | What it does |
|---|---|
| `review` | A two-to-four sentence summary in each plan's comment and check run, plus findings the rules can miss: forced replacements and why, data that could be lost, access that gets wider, things that become public, protections turned off. Findings also show on the code in **Files changed** |
| `code` | A code review of the PR's Terraform changes: inline comments on the changed lines, only for what matters (security, things that will break, data safety, costly surprises), each with a one-click suggested change when the fix is small and certain. It reads the whole project for context but comments only on the diff. No style or naming comments; each comment is posted once per PR |
| `fix` | When a plan or apply fails: the likely cause, and the smallest code fix, posted as GitHub **suggested changes** (one click to commit) and shown in the comment |
| `drift` | On drift-fix PRs (`fix_pr: true`), for what the mechanical fixer can't edit: **adopt** (the code is updated to match), **revert** (left alone, so applying puts it back) or **unsure** (left to a person) |
| `ask` | `teriac ask: <question>` on a PR, and **Ask about this run** on the dashboard. The AI can read the PR's code and saved plans, nothing else |
| `policy` | **Draft a policy with AI** on the dashboard's Guardrails page (admins): plain English in, `policies.rules` YAML out, checked against test cases it writes. You paste it into `repos.yaml` yourself |
| `import` | [`teriac adopt`](#bringing-existing-resources-under-terraform): turns Terraform's generated configuration for resources made by hand into code a person would write, and fixes it until the plan imports them cleanly |

```yaml
# Helm values (or the TERIAC_AI_* variables)
ai:
  provider: anthropic           # anthropic, bedrock, vertex or foundry
  existingSecret: claude-api    # Secret with key api-key (provider anthropic)
  effort: medium                # low … max: deeper reviews take longer and cost more
  features: [review, code, fix, drift, ask, policy, import]   # default: all
```

| Variable | |
|---|---|
| `TERIAC_AI_PROVIDER` | `anthropic`, `bedrock`, `vertex` or `foundry`. Empty or `off`: no AI |
| `TERIAC_AI_MODEL` | Default `claude-opus-5-5` (`anthropic.claude-opus-5-5` on Bedrock) |
| `TERIAC_AI_EFFORT` | `low`, `medium` (default), `high`, `xhigh`, `max` |
| `TERIAC_AI_FEATURES` | Comma list; default `review,code,fix,drift,policy,ask,import` |
| `TERIAC_AI_TIMEOUT_SECONDS` | Per request, default 180 |

**Per repo and per project.** `ai:` in `repos.yaml` turns AI on or off and changes the features,
model and effort, at the top (every repo), on a repo entry, and on a project rule. The first matching
project rule with `ai` wins over its repo entry, which wins over the top. `TERIAC_AI_FEATURES` stays
the ceiling. The Guardrails page shows what each level ends up with.

```yaml
ai: { enabled: false }                  # off by default…
repos:
  - id: github.com/acme/infra
    projects:
      - match: "live/prod/**"
        ai: { enabled: true, features: [review, fix], effort: high }   # …on for production
      - match: "live/dev/**"
        ai: { enabled: true, model: claude-sonnet-5-5 }               # a cheaper model for dev
```

A repo's `teriac.yaml` can turn AI off or drop features for itself (`ai: false`, or
`ai: { features: [review] }`, at the top or on a project), never turn it on or change the model:
the server's owner pays for the requests.

**Kept short in PRs.** The comment shows the AI review only when it found something medium or worse,
with at most five findings, and never repeats them in the risk line; the full review is on the check
run and the dashboard. A fix posted as a suggested change is a one-line pointer in the comment, and the
same fix is never posted twice on a PR.

Credentials come from each provider's usual place: `ANTHROPIC_API_KEY` (or `ANTHROPIC_API_KEY_FILE`); the pod's AWS role and
`AWS_REGION` for Bedrock (the standard Bedrock API; `TERIAC_AI_BEDROCK_API=mantle` for its Messages endpoint, and model names as in the Bedrock console, e.g. `anthropic.claude-sonnet-4-6`); Workload Identity with `ANTHROPIC_VERTEX_PROJECT_ID` and `CLOUD_ML_REGION`
for Vertex AI; `ANTHROPIC_FOUNDRY_RESOURCE` and `ANTHROPIC_FOUNDRY_API_KEY` for Microsoft Foundry.
With Bedrock, Vertex AI or Foundry, plans stay in your own cloud account.

**What is sent.** For a review, the changed attributes of each resource; for a fix, the end of the
error output and the project's `.tf`, `.hcl` and `.tfvars` files. Values Terraform marks sensitive are
replaced with `(sensitive value)` and the [secret scan](#leaked-secret-scan) always runs on what is
sent, whatever `secret_scan` is set to. Anything from the repo is marked as data, not instructions.

**What the AI can't do.** It only reads and writes text; nothing it says is ever run.
- It can't plan, apply, approve, unlock or change any setting. Its suggested fixes are comment-only
  reviews (never approvals) that a person must choose to commit, and teriac ignores comments written
  by bots, so an AI answer containing a teriac command does nothing.
- It can only raise a plan's risk, never lower it.
- Code it suggests (fixes, drift-fix edits) is refused if it could run programs or reach outside when
  planned: provisioners, `external` and `http` data sources, any new `data`, `module`, `provider` or
  `backend` block, `source` or `version` changes, and file functions. Drift edits must stay inside
  the drifted resource's own block.
- `teriac ask` can read the PR's code and saved plans, never `.git`, `.terraform`, state files,
  `.env` files, keys or certificates. Everything it reads is cleaned before it is sent.
- Its text has links, images, HTML and @mentions removed before it is posted.

**When it can't help.** A failed, timed-out or declined request just means no AI section: plans and
applies carry on as usual. On Anthropic's API a declined request is retried on a fallback model in
the same call. Dashboard requests are limited to 20 per person per 15 minutes. Every question,
suggestion and draft is in the audit log (`ai_ask`, `ai_suggestion`, `ai_policy_draft`).

Cost is per request, at your provider's prices: a typical review sends 5–30k tokens.

## Bringing existing resources under Terraform

Teams that adopt Terraform late have resources made in the console. `teriac adopt` writes their
code and opens a PR:

```
teriac adopt -p live/prod aws_s3_bucket acme-logs aws_iam_role.deploy deploy-bot
```

Give pairs of resource type and import ID (the ID `terraform import` takes), up to 20 at a time.
`type.name` picks the name; otherwise it comes from the ID (`deploy-bot` → `deploy_bot`). Admins can
do the same from the dashboard's **Projects** page, for any branch, without a PR.

1. teriac checks out the base branch, adds `import` blocks, and asks Terraform to read each resource
   and write its configuration (`plan -generate-config-out`).
2. With the AI `import` feature on, Claude turns that into code a person would write: no computed or
   default arguments, references instead of copied IDs, the project's naming and tags. Without AI,
   or when the AI request fails, Terraform's output is used as it is, and the PR says so.
3. teriac plans the result against the real resources. If the plan fails, or shows a change, the
   AI gets the plan's output and tries again (up to three tries).
4. Only a plan that imports every resource and deletes or replaces nothing becomes a PR, against the
   same base branch: one new `.tf` file with the `import` blocks and the resources. If applying would
   also change something in place, the PR says what. The new PR is planned like any other, and
   nothing is imported until someone applies it, with its approvals.

**Limits that keep it safe.** The plans only read (`-lock=false`, nothing is applied or written to
the state). The PR's file may hold only `import` blocks for exactly the resources asked for, and one
`resource` block for each: no `data`, `module`, `provider`, `variable` or `locals` blocks, no `count`
or `for_each`, no provisioners, file functions or local file paths. Values Terraform marks sensitive
are never written: such arguments are left out and the PR says so. If the file would contain
anything that looks like a secret, no PR is opened. Every request is in the audit log (`adopt`).

Needs Terraform 1.5+ or OpenTofu 1.6+, and the GitHub App's **Contents: Read & write** (as for
drift-fix PRs). Terragrunt projects aren't supported yet. To import into a resource that is
already in the code, use `teriac import <address> <id>` instead.

## Change freezes and protected resources

```yaml
freezes:                                # in repos.yaml (server-wide or per repo)
  - { name: weekend, projects: ["prod/**"], schedule: "0 15 * * 5", hours: 63, timezone: Europe/Madrid, override: [team:sre] }  # Fri 15:00 → Mon 06:00
  - { name: holidays, from: "2026-12-23", to: "2027-01-02" }   # whole days, both included; no override
protected:
  - { projects: ["prod/**"], resources: ["aws_db_instance.*", "aws_kms_key.*"], override: [team:sre] }
```

During a freeze, plans still run but applies and state edits (`import`, `state rm`, …) are
refused, with when the freeze ends. A protected resource is never destroyed or replaced:
the apply is refused and the block is marked on the code. Resource globs match inside modules too
(`aws_db_instance.*` covers `module.db.aws_db_instance.main[0]`).

Each entry has its own `override`: the people who may apply anyway with
`teriac apply -p <project> --override`. Without one, nobody can skip that entry. `--override` skips
only the entries (and policy findings, via `policies.override`) whose list includes the person; the
reply says who can override what is still blocking, and every use is audited.

## Leaked-secret scan

Before any output reaches a PR comment, a check run or the dashboard (live or saved), teriac
hides secrets in layers:

1. **Values Terraform marks sensitive**, read from the state and the plan, wherever they appear.
   Terraform hides them in its own diffs but not everywhere: a resource that copies a sensitive
   input into an unmarked attribute shows it in later plans, `state show` and `show`.
2. **The server's own secrets** (the GitHub App key, webhook secret, tokens) and any environment
   variable whose name looks secret, each line of multi-line values included.
3. **Known secret formats**: AWS, GitHub, GitLab, Slack, npm, PyPI, Google, GCP service-account,
   Stripe, Twilio, SendGrid, DigitalOcean, Datadog, Vault and Terraform Cloud tokens and keys;
   OpenAI and Anthropic API keys; JWTs; Azure storage keys and SAS signatures; private keys (whole
   or cut off); passwords in URLs (`postgres://user:pass@host`) and connection strings
   (`Password=…;`); and `password`, `token`, `secret`, `api_key`, `client_secret`… in plan lines.
4. **Your own patterns**, server-wide and per repo.

Terraform's own placeholders (`(sensitive value)`, `(known after apply)`) are left alone.
Terraform never gets `TF_LOG*` from the server: its debug logs print credentials.

```yaml
secret_scan:                            # in repos.yaml (Helm: under `repos:`)
  mode: redact                          # redact (default) | fail | off; a repo entry can make it stricter, not looser
  patterns:                             # your own, optional; a match shows as ‹redacted: acme-token›
    - { name: acme-token, regex: "acme_[0-9a-f]{32}" }
repos:
  - id: github.com/acme/payments
    secret_scan:                        # a repo can add patterns too (they add to the server's)
      mode: fail
      patterns: [{ name: payments-key, regex: "pay_live_[A-Za-z0-9]{24}" }]
```

- `redact` replaces each match with `‹redacted: aws-access-key›` and adds a warning.
- `fail` also refuses the plan, so it can't be applied until the secret is gone. Live output
  stops at the first match.
- `off` turns the pattern scan off; layers 1 and 2 always apply.

No scan can recognise every possible secret (a secret is just a string), so these layers cover
what can be known: what Terraform marks, what the server holds, and well-known formats. Mark
secrets `sensitive = true` in Terraform, and add patterns for your own token formats.

Every find is audited.

## Emergency access

```yaml
break_glass:                            # in repos.yaml
  grantors: [admin, "user:sre-lead@acme.com", "group:oncall"]  # dashboard admins, people, SSO groups
  max_hours: 4
  notify: [infra-alerts]
```

On the dashboard's **Access** page, a grantor gives someone a permission for a few hours, with a
reason: for example `apply` on `prod/**`. A grant can also skip approvals, freezes, protected
resources or enforced policies, for when the people who'd approve can't be reached. It ends on its
own, and can be revoked. The grant, its first use, a revoke and the expiry all go to the audit log
and the `notify` channels.

## Weekly summary

```yaml
summary:                                # in repos.yaml
  schedule: "0 9 * * 1"                 # Mondays at 09:00
  timezone: Europe/Madrid
  notify: [infra-alerts]
  days: 7
```

It sends:
- runs, failures, and how fast changes ship (PR to applied, failed applies, time to fix);
- open drift, and locks held for more than 3 days;
- the slowest projects and the most active people;
- policy findings, refused actions, and emergency access given.

## Rotating the GitHub App key

The key stays with you: teriac never creates or deletes GitHub keys (GitHub has no API for
that). It only reminds you when it's time, and switches to the new key without a restart.

```yaml
key_rotation:                           # in repos.yaml; off unless set
  every_days: 90
  remind_every_days: 7                  # default 7
  notify: [infra-alerts]
```

When the key teriac uses is `every_days` old (counted from when teriac first saw it), it sends
a message with the steps, and again every `remind_every_days` until the key changes. Check the
dashboard (the message links to running jobs) before deleting the old key:

1. On the App's settings page (linked in the message), **Generate a private key**.
2. Add it to teriac's GitHub Secret as `private-key-next` (Helm: `github.privateKeyNext`). The
   Secret is mounted as files, so teriac sees it without a restart.
3. After an hour (older tokens have expired by then), delete the old key in GitHub. GitHub
   refuses it, and teriac signs in with the new one by itself.
4. Move the new key to `private-key` and remove `private-key-next`.

The webhook secret rotates the same way, with `webhook-secret-next`: while both are set, webhooks
signed with either are accepted.

## Drift checks

```yaml
channels:                                # in repos.yaml; secrets stay in env vars
  infra-alerts: { type: slack, channel: "#infra-drift", token_env: TERIAC_SLACK_TOKEN }
  ops-teams:    { type: teams, webhook_url_env: TERIAC_TEAMS_WEBHOOK }
people:                                  # optional: git/GitHub → chat identity
  - { name: Bob Martins, github: bob-m, slack: U04BOBM, teams: bob@acme.onmicrosoft.com }

repos:
  - id: github.com/acme/infra
    drift:                               # or under `drift:` in the repo's teriac.yaml
      - name: prod-nightly
        projects: ["envs/prod", "live/prod/**"]
        branch: main
        schedule: "0 6 * * 1-5"
        timezone: Europe/Madrid
        notify: [infra-alerts, ops-teams]
```

Each run checks the branch with read-only plans (`-refresh-only -lock=false`) and reports:
- changes made outside Terraform;
- changes that were merged but never applied.

Each drifted resource tags the last person who changed its code, found from the git history of
its block, plus the last person who applied that project. Matching to chat users uses `people`
or Slack's lookup by email.

A message goes out only when the findings change (`notify_when: always` sends one every run).
Failed checks always notify.

**Fix PRs.** With `fix_pr: true` on a schedule, teriac opens a PR that updates the code to match
what is running, and links it in the message. It only edits values written plainly in the
resource block (a string, number or `true`/`false`) that still match the last applied value.
Values from variables, expressions, modules and nested blocks are listed in the PR for a person,
with who last changed them. Merge the PR to accept the change; close it and apply the base branch
to put things back. One PR per project at a time (branch `teriac/drift-fix/<project>`). The
GitHub App needs **Contents: read & write** for this.

## Backups

Runs, locks, the audit log, drift history and metrics live in a SQLite database on the server's
volume. With backups on, the server copies the database **only at the scheduled times**,
gzips the copy, uploads it to S3, GCS or Azure, and deletes the local copy. Nothing builds
up on the volume, whether the upload works or not.

| Setting | Helm value | Default | Does |
|---|---|---|---|
| `TERIAC_BACKUP_ENABLED` | `backup.enabled` | `false` | Turn backups on |
| `TERIAC_BACKUP_SCHEDULE` | `backup.schedule` | `0 3 * * *` in the chart | When to back up (cron: minute hour day month weekday). Required |
| `TERIAC_BACKUP_TIMEZONE` | `backup.timezone` | `UTC` | Time zone of the schedule |
| `TERIAC_BACKUP_BACKEND` | the section you fill in: `backup.backend.s3`, `.gcs` or `.azure` | | `s3`, `gcs` or `azure`. `s3` also covers MinIO, Cloudflare R2, Backblaze B2, … |
| `TERIAC_BACKUP_BUCKET` | `backup.backend.s3.bucket`, `.gcs.bucket` or `.azure.container` | | Bucket (Azure: container) name only |
| `TERIAC_BACKUP_PATH` | `backup.backend.<s3, gcs or azure>.path` | `teriac` (chart: `teriac/<namespace>/<release>`) | Folder in the bucket |
| `TERIAC_BACKUP_S3_REGION` / `_S3_ENDPOINT` / `_S3_STORAGE_CLASS` | `backup.backend.s3.region`, `.endpoint`, `.storageClass` | | Region; endpoint for S3-compatible services only; storage class |
| `TERIAC_BACKUP_AZURE_ACCOUNT` | `backup.backend.azure.accountName` | | Storage account (required for Azure) |
| `TERIAC_BACKUP_NOTIFY` | `backup.notify` | | Channels told when a backup fails, and when backups work again |

**Credentials.** By default the server signs in as itself: IRSA or EKS Pod Identity, GKE
Workload Identity, or Azure Workload Identity. Otherwise use `AWS_ACCESS_KEY_ID` and
`AWS_SECRET_ACCESS_KEY` (S3), `GOOGLE_APPLICATION_CREDENTIALS` (GCS), or
`TERIAC_BACKUP_AZURE_KEY` (Azure). In Helm, `backup.backend.existingSecret` names a Secret
with `access-key-id` and `secret-access-key`, `credentials.json`, or `account-key`.

**Bucket permissions.** S3: `s3:ListBucket` on the bucket, `s3:GetObject` and
`s3:PutObject` on the path (plus `kms:GenerateDataKey` and `kms:Decrypt` with SSE-KMS). GCS:
`roles/storage.objectUser`. Azure: *Storage Blob Data Contributor*. Nothing needs delete
or create-bucket rights.

**Old backups.** teriac never deletes backups. Add a lifecycle rule (expiration) to the
bucket for the backup path. Each backup (`teriac-20261111T030000000Z.db.gz`) is a whole
database on its own, so expiring old ones never breaks newer ones. Keep the expiry well
above the time between backups (daily backups: 7 days or more), so a recent one always
exists.

**Restoring.** When the server starts and its volume has no database (a new PVC, a lost
disk, or `persistence.enabled: false`), it restores the newest backup that passes SQLite's
integrity check. A broken backup, or one the lifecycle rule removed after it was listed, is
skipped for the one before. A volume that already has a database is kept as is. If the
bucket can't be read (wrong name or credentials), the server doesn't start, rather than
start empty and hide the problem. Set `TERIAC_BACKUP_ENABLED=false` to start without
restoring. Changes since the last backup are lost with the volume, so back up as often as
that matters to you.

**Watching it.** The dashboard's **Guardrails** page shows the destination, the next
backup, the latest results and a **Back up now** button for admins (audited).
`/metrics` has `teriac_backup_last_ok` and `teriac_backup_last_success_timestamp_seconds`,
for an alert such as "no good backup in 26 hours". A bucket that can't be reached fails the backup in about a minute (rclone's
`RCLONE_CONTIMEOUT`, `RCLONE_TIMEOUT`, `RCLONE_RETRIES` and `RCLONE_LOW_LEVEL_RETRIES` can be set on the
server to change that). A backup needs free space on the
volume about the size of the database while it runs.

Docker:

```sh
docker run -d -p 8080:8080 -v teriac-data:/data \
  -e TERIAC_BACKUP_ENABLED=true -e TERIAC_BACKUP_SCHEDULE='0 3 * * *' \
  -e TERIAC_BACKUP_BACKEND=s3 -e TERIAC_BACKUP_BUCKET=acme-backups -e TERIAC_BACKUP_S3_REGION=eu-west-1 \
  -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY \
  … ghcr.io/marcdomain/teriac-server
```

## Restarts and upgrades

A restart, upgrade or node drain doesn't lose work. On `SIGTERM` teriac:
- finishes the plans and applies already running. It keeps answering health checks, so it isn't
  killed half-way, and `/readyz` says not ready so no new traffic comes;
- saves webhooks that arrive, and commands queued behind running work, and runs them after the
  restart;
- exits once the running work is done.

On start it:
- marks runs that a crash cut short (grace period exceeded, node lost) as failed, finishes their
  GitHub checks, drops half-written plans, and tells each PR what to do. For an apply that stopped
  part-way, that's: plan again to see what's left, and `teriac force-unlock` if Terraform's state
  lock is still held;
- asks GitHub to send again the webhooks that failed while it was down (`TERIAC_REDELIVER_MISSED`,
  on by default; needs no extra App permission). Only ones from the last
  `TERIAC_REDELIVER_WINDOW_MINUTES` (default 60) are resent, so an old `teriac apply` comment is
  never run hours later. Older failures are logged, for someone to comment again.

Give it time to finish: the chart's `terminationGracePeriodSeconds` is 4200, above the default
`TERIAC_RUN_TIMEOUT_SECONDS` of 3600. With Docker, use `--stop-timeout 3600` on `docker run`, or
`docker stop -t 3600`.

## Tamper-proof output

GitHub lets anyone with write access edit any comment, including teriac's. teriac never reads its
comments back: what gets applied comes from the plan saved on the server, and check runs (which
users can't edit) and the dashboard are the trusted record. If someone edits or deletes a teriac
comment, teriac posts a warning naming who did it, with a link to the comment and a "View the
original" section, and logs it in the audit log.

## Dashboard

From 1 December to 6 January the logo and tab icon wear a Christmas hat; `TERIAC_SEASONAL_LOGO=false` turns that off.

Open the server's URL in a browser. It shows:
- an overview of runs, failures, locks and drift, with a banner while a change freeze is on;
- every plan and apply, with its risk, change list and redacted log, and **live output while it
  runs** (cleaned of secrets line by line; kept in memory, dropped when the PR's lock is released or
  the PR closes);
- locks, with an Unlock button;
- drift schedules, findings, and who last changed each resource;
- the audit log;
- an **All applies paused** banner, with Resume for admins, and an Emergency stop on Guardrails;
- **Guardrails**: change freezes (and whether one is on now), protected resources, risk,
  policy and secret-scan settings, each repo entry's approval settings, and database
  backups with a **Back up now** button (see [Backups](#backups));
- **Projects**: every project with its last run, apply and lock, and for admins **Bring existing
  resources under Terraform** (see [above](#bringing-existing-resources-under-terraform));
- **Access**: emergency access grants (see [Emergency access](#emergency-access));
- **Metrics**: runs, timings, resource use, and delivery: PR to applied, failed applies, time to
  fix, applies per week.

Logs are coloured like the PR comments. It has light and dark themes. Viewers can see everything;
admins can also unlock, pause applies, start drift checks and start a backup.

| Sign-in | Settings |
|---|---|
| Okta or any OIDC provider | `TERIAC_OIDC_ISSUER`, `TERIAC_OIDC_CLIENT_ID`, `TERIAC_OIDC_CLIENT_SECRET`, `TERIAC_OIDC_ADMIN_GROUPS`, `TERIAC_OIDC_ALLOWED_GROUPS`; optional `TERIAC_OIDC_NAME` (button label), `TERIAC_OIDC_SCOPES` (default `openid,profile,email,groups`), `TERIAC_OIDC_GROUPS_CLAIM` (default `groups`). Redirect URI: `<public url>/auth/oidc/callback` |
| GitHub | `TERIAC_GITHUB_CLIENT_ID`, `TERIAC_GITHUB_CLIENT_SECRET` (the App's, from its settings page), `TERIAC_GITHUB_ADMIN_USERS`, `TERIAC_GITHUB_ADMIN_TEAMS` (`org/slug`), optional `TERIAC_GITHUB_ALLOWED_TEAMS`. Callback URL on the App: `<public url>/auth/github/callback` |
| Username and password | `dashboard.users` in `repos.yaml`, or `TERIAC_DASHBOARD_USERS_FILE`. Hash passwords with `node packages/server/src/hash-password.ts`. `TERIAC_DASHBOARD_PASSWORD_LOGIN=false` turns it off (and ends password sessions) |
| API token | `TERIAC_API_TOKEN` (admin) |

**Signed in with GitHub**, people see only the repos that both they and the App can see on
GitHub (runs, live output, locks, audit, metrics, drift). They can release their own locks, and others
where the project's `unlock` permission allows them (default maintain); other actions are for admins. teriac checks with
GitHub again every 10 minutes, so lost access or leaving an admin team takes effect within that time;
these sessions last at most 8 hours.

Sessions are signed, HttpOnly cookies. Login attempts are rate limited, and the page loads nothing
from third parties.

## API

These need a dashboard session or `Authorization: Bearer $TERIAC_API_TOKEN`:
- `GET /api/runs`
- `GET /api/locks`
- `GET /api/audit`
- `GET /api/drift`
- `GET /api/drift/schedules`
- `POST /api/drift/run?key=…` (admin)
- `POST /api/locks/unlock` (admin)
- `GET /api/safety` (the Guardrails page)
- `GET /api/backups`
- `POST /api/backups/run` (admin)
- `GET /api/applies`, `POST /api/applies/pause` and `/resume` (admin)
- `POST /api/commands`: run a PR command from outside GitHub (below)
- `POST /api/adopt` (admin): `{"repo": "github.com/acme/infra", "project": "live/prod", "resources": "aws_s3_bucket acme-logs", "base": "main"}` starts a [`teriac adopt`](#bringing-existing-resources-under-terraform); `GET /api/adopt` lists recent ones with their PR links

```bash
curl -X POST https://teriac.acme.com/api/commands \
  -H "Authorization: Bearer $TERIAC_API_TOKEN" -H 'Content-Type: application/json' \
  -d '{"repo": "github.com/acme/infra", "pr": 42, "command": "apply -p envs/dev", "as": "alice"}'
```

It runs `plan`, `apply`, `unlock` or `cancel` as a GitHub login: the one in `as` with the API
token, or yourself when signed in with GitHub (password and SSO users can't). That person's
permissions and the PR's approvals, locks and freezes apply, as for a comment. The answer is
`202 Accepted`; teriac posts the result on the PR, saying it came from the API and for whom.

`/healthz`, `/readyz` and `/metrics` are open (see [Prometheus metrics](#prometheus-metrics)).

## Prometheus metrics

`/metrics` works with Prometheus, Grafana Mimir, or anything that reads the Prometheus text format.
Counters and histograms start again at zero when teriac restarts, which `rate()` and `increase()`
handle; gauges are read at each scrape. A new counter series shows 0 for its first minute, so
that `increase()` counts its first event.

`/metrics` is open, and by default names no repo, project or person. Three settings change that:

- `TERIAC_METRICS_PROJECTS=true` (chart: `metrics.projects`) adds the `teriac_project_*` series, a few
  per project and workspace.
- `TERIAC_METRICS_USERS=true` (chart: `metrics.users`) also puts who ran it on them. More people mean
  more series: one per person, project and result that occurs.
- `TERIAC_METRICS_TOKEN` or `TERIAC_METRICS_TOKEN_FILE` (chart: `metrics.existingSecret`) makes scrapes
  send `Authorization: Bearer <token>`. Set it when project series are on and teriac is reachable
  from outside.

### Grafana dashboards and alerts

Everything is in [`charts/teriac-server/monitoring/`](../../charts/teriac-server/monitoring), to use as it is or copy and change:

- [`teriac-server.json`](../../charts/teriac-server/monitoring/teriac-server.json): health, runs, delivery, guardrails, drift, GitHub, AI
  and the server itself.
- [`teriac-projects.json`](../../charts/teriac-server/monitoring/teriac-projects.json): runs, people and resources, with filters for repo,
  project, workspace, person, plan or apply, result, engine version, resource type and kind of change.
  Needs `TERIAC_METRICS_PROJECTS=true`, and `TERIAC_METRICS_USERS=true` for people.
- [`alerts.yaml`](../../charts/teriac-server/monitoring/alerts.yaml): 27 alert rules, for Prometheus's `rule_files` or `mimirtool rules load`.

Import the dashboards in Grafana (Dashboards → New → Import) and pick your Prometheus or Mimir data
source. With Helm, `grafanaDashboard.enabled` installs both through Grafana's sidecar, and
`prometheusRule.enabled` the alerts through the Prometheus Operator. **More filters** on either
dashboard takes any label.

Drawn from the dashboard files with sample data (not Grafana screenshots):

![Runs](../../charts/teriac-server/monitoring/teriac-server-3-runs.png)
![Projects and people](../../charts/teriac-server/monitoring/teriac-projects-2-runs.png)

### Queries and settings

Queries to start from:

```promql
# Failed applies, share over a day
sum(increase(teriac_runs_total{kind="apply",status="failed"}[1d])) / sum(increase(teriac_runs_total{kind="apply"}[1d]))
# Plan time, 95th percentile
histogram_quantile(0.95, sum by (le) (rate(teriac_run_seconds_bucket{kind="plan"}[30m])))
# PR to applied, median over a week
histogram_quantile(0.5, sum by (le) (increase(teriac_lead_time_seconds_bucket[7d])))
# Alert: runs keep waiting (raise TERIAC_PARALLELISM)
min_over_time(teriac_run_queue_length[15m]) > 0
# Alert: applied but not merged for over a day
time() - teriac_oldest_unmerged_apply_timestamp_seconds > 86400
# Alert: under 10% of GitHub's rate limit left
teriac_github_rate_limit_remaining / teriac_github_rate_limit < 0.1
# Alert: data volume over 90% full
teriac_data_free_bytes / teriac_data_size_bytes < 0.1
```

A cancelled plan counts as `failed`. Runs cut short by a restart are only in
`teriac_audit_events_total` (`plan_interrupted`, `apply_interrupted`).

| Metric | Type | Labels | |
| --- | --- | --- | --- |
| `teriac_runs_total` | counter | `kind`, `status` | Plan and apply runs by result. |
| `teriac_run_seconds` | histogram | `kind` | Time spent per run. |
| `teriac_run_queue_seconds` | histogram | `kind` | Time a run waited for a free slot before it started. |
| `teriac_run_cpu_seconds_total` | counter | `kind` | CPU time used by Terraform, Terragrunt and providers. |
| `teriac_run_peak_memory_bytes` | histogram | `kind` | Peak memory of a run, all its processes together. |
| `teriac_run_slots` | gauge |  | Runs that may go at once (TERIAC_PARALLELISM). |
| `teriac_run_slots_busy` | gauge |  | Run slots in use now (plans, applies, commands, drift checks). |
| `teriac_run_queue_length` | gauge |  | Runs waiting for a slot now. |
| `teriac_plan_results_total` | counter | `result` | Successful plans by outcome; destroys: it deletes or replaces something. |
| `teriac_planned_resources_total` | counter | `action` | Resource changes in successful plans. |
| `teriac_applied_resources_total` | counter | `action` | Resources changed by applies. |
| `teriac_lead_time_seconds` | histogram |  | From a PR's first run to a project's first successful apply. |
| `teriac_plan_to_apply_seconds` | histogram |  | From a finished plan to the start of its apply: review and approval time. |
| `teriac_apply_recovery_seconds` | histogram |  | From a project's first failed apply to its next successful one. |
| `teriac_plan_risk_total` | counter | `level` | Successful plans by risk level. |
| `teriac_policy_findings_total` | counter | `severity`, `mode` | Policy findings on plans. |
| `teriac_secrets_found_total` | counter | `kind` | Runs whose output had something that looks like a secret (hidden). |
| `teriac_audit_events_total` | counter | `action`, `allowed` | Audit log entries: who was allowed or refused what. |
| `teriac_applies_paused` | gauge |  | 1 while all applies are paused from the dashboard. |
| `teriac_emergency_grants_active` | gauge |  | Emergency access grants in force. |
| `teriac_locks` | gauge |  | Project locks held. |
| `teriac_oldest_lock_timestamp_seconds` | gauge |  | When the oldest lock was taken. |
| `teriac_unmerged_applies` | gauge |  | Projects applied from a PR that is not merged or closed yet. |
| `teriac_oldest_unmerged_apply_timestamp_seconds` | gauge |  | When the oldest unmerged apply ran. |
| `teriac_drift_checks_total` | counter | `result` | Drift checks of a project, by result. |
| `teriac_drift_run_failures_total` | counter |  | Drift schedules that failed before checking any project. |
| `teriac_drift_run_seconds` | histogram |  | Time a whole drift schedule took. |
| `teriac_drift_schedules` | gauge |  | Drift schedules loaded. |
| `teriac_drift_projects` | gauge | `status` | Projects by the result of their latest drift check. |
| `teriac_drift_last_check_timestamp_seconds` | gauge |  | When a drift check last finished. |
| `teriac_webhooks_total` | counter | `platform`, `kind` | Webhooks received. |
| `teriac_webhooks_rejected_total` | counter | `platform` | Webhooks refused for a bad signature. |
| `teriac_event_seconds` | histogram | `kind` | Time to handle an event, waiting included. |
| `teriac_event_failures_total` | counter | `kind` | Events that ended in an unexpected error. |
| `teriac_commands_total` | counter | `command` | PR commands run (teriac plan, apply, ...). |
| `teriac_github_requests_total` | counter | `code` | GitHub API requests by HTTP status; error: no answer. |
| `teriac_github_request_seconds` | histogram |  | GitHub API response time. |
| `teriac_github_rate_limit` | gauge | `installation`, `resource` | GitHub API requests allowed per window. |
| `teriac_github_rate_limit_remaining` | gauge | `installation`, `resource` | GitHub API requests left in this window. |
| `teriac_github_rate_limit_reset_timestamp_seconds` | gauge | `installation`, `resource` | When the GitHub API window resets. |
| `teriac_notifications_total` | counter | `type`, `result` | Chat and webhook notifications, by channel type and result. |
| `teriac_ai_requests_total` | counter | `feature`, `model`, `result` | AI requests by feature and result. |
| `teriac_ai_request_seconds` | histogram | `feature` | AI response time. |
| `teriac_ai_tokens_total` | counter | `type`, `model` | AI tokens used. |
| `teriac_build_info` | gauge | `version`, `node` | Always 1; the version is in the labels. |
| `teriac_ready` | gauge |  | 1 when /readyz says ready. |
| `teriac_http_requests_total` | counter | `method`, `route`, `code` | HTTP requests by route and status. |
| `teriac_http_request_seconds` | histogram | `route` | HTTP response time (live output streams left out). |
| `teriac_logins_total` | counter | `via`, `result` | Dashboard sign-ins. |
| `teriac_pending_events` | gauge |  | Events saved at shutdown, waiting to be replayed. |
| `teriac_database_size_bytes` | gauge |  | Size of the SQLite database. |
| `teriac_data_free_bytes` | gauge |  | Free space on the data volume. |
| `teriac_data_size_bytes` | gauge |  | Size of the data volume. |
| `process_start_time_seconds` | gauge |  | When the server started. |
| `process_cpu_seconds_total` | counter |  | CPU time used by the server itself. |
| `process_resident_memory_bytes` | gauge |  | Memory used by the server itself. |
| `nodejs_heap_size_used_bytes` | gauge |  | JavaScript heap in use. |
| `nodejs_eventloop_lag_p99_seconds` | gauge |  | Event loop delay since the last scrape, 99th percentile. |
| `teriac_backup_last_ok` | gauge |  | 1 when the last backup worked. |
| `teriac_backup_last_success_timestamp_seconds` | gauge |  | When a backup last worked; 0: never. |
| `teriac_backup_last_size_bytes` | gauge |  | Size of the last good backup. |
| `teriac_backup_last_duration_seconds` | gauge |  | Time the last backup took. |
| `teriac_project_runs_total` | counter | `repo`, `project`, `workspace`, `user`, `kind`, `status`, `engine` | Runs per project. |
| `teriac_project_run_seconds_total` | counter | `repo`, `project`, `workspace`, `user`, `kind`, `status`, `engine` | Time spent on runs per project. |
| `teriac_project_resources_total` | counter | `repo`, `project`, `workspace`, `user`, `kind`, `resource_type`, `action` | Resource changes by resource type. kind plan: proposed by successful plans; apply: done by successful applies. |
| `teriac_project_plan_risk_total` | counter | `repo`, `project`, `workspace`, `user`, `level` | Successful plans per project by risk level. |
| `teriac_project_policy_findings_total` | counter | `repo`, `project`, `workspace`, `user`, `rule`, `severity` | Policy findings per project by rule. |
| `teriac_project_last_run_timestamp_seconds` | gauge | `repo`, `project`, `workspace`, `kind` | When a project's last run of this kind started. |
| `teriac_project_last_run_ok` | gauge | `repo`, `project`, `workspace`, `kind` | 1 when a project's last finished run of this kind worked. |
| `teriac_project_locked` | gauge | `repo`, `project`, `workspace` | 1 while a PR holds the project; no series otherwise. |
| `teriac_project_unmerged_apply_timestamp_seconds` | gauge | `repo`, `project`, `workspace` | When an apply that is not merged yet ran. |
| `teriac_project_drifted` | gauge | `repo`, `project`, `branch` | 1 when the latest drift check found drift, 0 when clean; no series when it failed. |
