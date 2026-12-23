# Phase 6 proposal: telemetry for the home-primary platform

Status: **built 2026-12-13 (code, tests and Terraform in this repo). Not deployed: see section 10.**

**Who deploys (decided 2026-12-13):** this repo's work stays in code. Claude writes the telemetry code and the
Terraform here and runs the local tests. Claude does **not** run `terraform plan` or `apply`, redeploy a
Lambda, or change anything in live AWS. You deploy, following section 10.

All changes are to the dashboard's own stack in `infra/`. **No platform resource is modified.** Platform
resources are looked up by name, as `infra/main.tf` already does.

## 1. Decision: where job telemetry comes from

**Recommendation: the telemetry Lambda reads DynamoDB in its existing 1-minute poll.** The in-cluster
exporter keeps only what DynamoDB cannot see.

| | Telemetry Lambda polls DynamoDB (recommended) | Exporter reads DynamoDB |
|---|---|---|
| Works while EC2 sleeps | **Yes.** That is when the home PC does most jobs. | No: it misses exactly the new home path |
| Latency | ≤ 60 s; events keep their source timestamps (`started_at`/`completed_at`) | ~2 s |
| New parts | One reader module, one read-only IAM statement | Exporter rewrite and IAM on the platform's node role, which is the platform's to change |
| Pseudonyms | Needs the job salt: `ssm:GetParameter` on the dashboard's own parameter | Already has it |

**Exporter afterwards:**
- Retire its SQLite job-step path: `DB_PATH`, `JobStore` and `poll_steps`, plus their tests.
- Keep it for pod readiness, KEDA, vLLM, GPU node join and Cluster Autoscaler events. Those exist only
  while EC2 is awake anyway.
- Nothing about this is deployed by the plan. The exporter manifests are applied separately, as today.

## 2. What gets read, and what never does

### Heartbeat

The poll runs `Query pk = "HEARTBEAT"` with `ProjectionExpression = last_seen, accepting_jobs`. The
online rule matches the Lambda's own: a node counts as online when its last beat is under 90 s old. The
poll emits `home.heartbeat {online, accepting, nodes}` only when one of those three values changes.

The `sk` (the node name) is not projected, so it is never read. The node count comes from the number of
items returned.

### Jobs

The poll runs `Query gsi1` with `gsi1pk = "JOB"`, `gsi1sk >= <now − 2 h>`, newest first, limit 50. The
projection is fixed:
- `job_id`, `job_type`, `#status`, `current_step`, `lease_owner`, `lease_expires_at`
- `created_at`, `started_at`, `completed_at`, `updated_at`
- `result_ref`

Two of those are reduced inside the reader, and the raw values never leave it:
- `lease_owner` becomes `home` or `cloud`. The raw value contains a host name.
- `result_ref` becomes a yes/no. The raw value contains the bucket name, which contains the account ID.

### Steps

For jobs whose `updated_at` moved since the last poll, the poll runs
`Query pk = JOB#<id>, begins_with(sk, "STEP#")` with a fixed projection:
`step_id, attempt, #state, started_at, completed_at`.

### Never read

Enforced by tests, as the exporter tests do today:
- `payload_json`, `payload_ref`, `result_json`
- `error`, `output_json`
- `idempotency_key`, `submitted_by`
- `model`, `IDEMP#` and `OUTBOX` items
- the heartbeat `sk`, `capabilities` and `version`

A test fails if any Query is sent without a `ProjectionExpression`, or projects anything outside the
allowlist. Another feeds poisoned items (host names, ARNs, account IDs) through the reader and checks that
`assert_public_safe` stays clean. Job ids are pseudonymised with the same salted HMAC the ingest Lambda
uses, so a job keeps one pseudonym whichever path reports it.

### Facts become events

The reader keeps a small per-job snapshot in the dashboard's own table, under `meta`, keyed by
pseudonym:

| Change seen | Event | Confidence |
|---|---|---|
| Lease owner appears or changes | `job.leased {owner, queue}` (queue `gpu` if the lease came after `step_gpu_dispatch`) | observed |
| Lease present with `lease_expires_at < now` | `job.leased {owner: none}` | inferred |
| `step_triage` / `step_decision` recorded | `laya.gate {result: reject if REJECTED, decision for step_decision, else pass, at}` | observed, `at` inferred |
| `step_gpu_dispatch` recorded while the lease owner was home, or the tower was stopped | `job.forwarded {}` (no reason: it is only in `output_json`) | observed |
| `step_gpu_dispatch` recorded by the cloud | `job.enqueued {queue: gpu}` | observed |
| `step_generation` attempt n | `job.generate {attempt, at}` | observed, `at` inferred |
| `step_verification` attempt n | `laya.verify {attempt, at}` (no pass/fail: that is not on the step) | observed |
| Status goes back to `queued` after `running` | `job.failed {queue: workflow}` (`receiveCount` from the step attempt) | inferred |
| Terminal status | `job.finished {outcome, executedBy}` (home if a home lease was seen or the tower was stopped throughout; else cloud) | outcome observed, executor inferred |

`at` and `executedBy` come from the last lease owner seen. If none was seen, they come from whether the
tower was stopped at the step's time.

## 3. Wake Lambda log subscription: new fixed phrases

These are added to `FILTER_PHRASES` and to `wake_filter_phrases` in `infra/ingest.tf`, which a test already
keeps in sync. Only the parts named below are used from each line.

| Phrase | Line | What is kept |
|---|---|---|
| `Home node online` | `Home node online=%s nodes=%s` | Only `online=(True\|False)`, via a fixed regex: `True` → `lambda.invoked {skip_wake}`, `False` → nothing (the following `Triggering StartInstances` already gives `wake`). Node names are never used. |
| `CloudWatch alarm` | `CloudWatch alarm %s is in state %s` | The queue from the name's suffix (`-workflow-queue-age-wake` / `-gpu-queue-age-wake`) and the state. ALARM → `alarm.state` + `lambda.invoked {alarm_wake}`. The name is never published. |

"Pre-warm skipped" is not a log line, so the dashboard infers it from what the Lambda logs. The reducer
already marks a skip within 5 s of the morning tick as "pre-warm skipped", and keeps it as inferred.

**Proposals for you to make in the platform repo** (optional; the dashboard works without them):
- `handle_scheduled_prewarm` should log `"Scheduled pre-warm skipped: home node online"`.
- `handle_submit_job` should log `"Wake skipped: home node online"` instead of relying on the
  `online=` line.
- The home node should also write `forward_reason` and `executed_by` on the job record (Home-node repo).
  Both are fixed values, so the dashboard could publish them as observed.

## 4. Alarm state changes

A new EventBridge rule, owned by the dashboard:
- source `aws.cloudwatch`, detail-type `CloudWatch Alarm State Change`
- `detail.alarmName` prefix-matched to `personal-ai-workflow-queue-age-wake` and `personal-ai-gpu-queue-age-wake`
- target: the telemetry Lambda

A new branch in `normalize.py` maps it to `alarm.state {queue, state}`. The alarm name and ARN are
dropped. That gives OK, INSUFFICIENT_DATA and ALARM transitions; the log line above only covers ALARM.

## 5. Terraform changes (`infra/`)

```hcl
data "aws_dynamodb_table" "jobs" { name = "${var.platform_prefix}-jobs" }   # looked up, never managed

# telemetry role: read-only, this table and its index only
statement {
  actions   = ["dynamodb:Query"]
  resources = [data.aws_dynamodb_table.jobs.arn, "${data.aws_dynamodb_table.jobs.arn}/index/gsi1"]
}
statement {                       # job salt for pseudonyms (the dashboard's own parameter)
  actions   = ["ssm:GetParameter"]
  resources = [aws_ssm_parameter.job_salt.arn]
}

resource "aws_cloudwatch_event_rule" "alarms" { ... }              # section 4
# plus its target and lambda permission, as the existing rules have
locals { wake_filter_phrases = [ ...existing five..., "Home node online", "CloudWatch alarm" ] }
# telemetry env: JOBS_TABLE (name), HOME_DENY_WORDS_PARAM (SSM SecureString you set; the PC's host name)
```

**Notes:**
- `GetItem` isn't needed: every read is a Query.
- The salt parameter is a SecureString encrypted with the default `aws/ssm` key, which needs no extra KMS statement.
- The same apply also redeploys the Lambda code. That ships the quiet-run fix from Phase 2.

**Deny words:** I'd create an SSM SecureString `/<project>/deny-words` with the value `unset`. You put the
PC's host name in it yourself, so the name never appears in this repo or in Terraform state.

## 6. Cost estimate

This uses public on-demand list prices for eu-north-1, which I'll confirm with the Pricing API once AWS
access is back. Reads are eventually consistent, so each Query costs 0.5 read units per 4 KB of items read,
with a minimum of 0.5. A ProjectionExpression does **not** reduce what is charged: whole items are metered.

| Item | Volume | Monthly |
|---|---|---|
| Heartbeat Query | 1,440/day, 1 small item | ~22,000 RRU → **~$0.003** |
| gsi1 Query, idle | 1,440/day, 0 items | ~22,000 RRU → **~$0.003** |
| gsi1 Query, busy | ~20 jobs/day, each read for 2 h (120 polls); items up to ~70 KB when the payload is inline | ~150,000–400,000 RRU → **$0.02–0.06** |
| Step Queries | only for jobs that changed | **< $0.01** |
| Telemetry Lambda, extra time | ~100 ms × 1,440/day at 256 MB | ~1,100 GB-s → **≤ $0.02** (free tier likely covers it) |
| EventBridge alarm rule | AWS service events | **$0** |
| Extra log lines into ingest | one line per submit plus a few per alarm | **~$0** |
| SSM GetParameter | standard tier, cached 5 min | **$0** |
| **Added total** | | **≈ $0.03–0.10/month; worst case under $0.30** |

The platform's two alarms are billed to the platform, not the dashboard: list price is $0.10 each per
month, unless the free tier's 10 alarms cover them. The asleep floor will include DynamoDB storage and the
alarms **only from measured Cost Explorer values**.

The dashboard stays well under the $5/month target.

## 7. Costs panel (code only, no infra)

- `costs.py`: add `DynamoDB` and `CloudWatch` groups by component. They join the asleep floor only if
  billed charges show up in the measured window.
- `Ledger.tsx` gets a new labelled estimate, **"Cloud time avoided by the home PC (estimate, not billed)"**.
  It counts jobs with `executedBy = home`, times a sample tower-plus-pod cold start at the tower's list
  rate, plus pre-warms skipped × the old pre-warm wake.
- "Morning wakes with no GPU work" leaves out runs whose pre-warm was skipped.

## 8. Order of work once approved

1. Reader module and its tests, with the projection allowlist and poisoned-item tests.
2. Log phrases and the alarm rule normaliser, with tests.
3. Wire the reader into the poll, plus the deny-word loader.
4. Costs panel.
5. Exporter: remove the SQLite path.
6. Hand over: you run the steps in section 10.

## 9. Before any of this touches AWS

- The AWS tools here report "session expired". Please run `aws login` so I can confirm prices, check
  that the jobs table, its `gsi1` and the two alarms exist under the names above, and check that live
  uses `JOB_STORE_TYPE=dynamodb`.
- Project rules: confirm your selected Region in AWS Settings > View all projects > Overview > Additional
  Info > Region (expected: eu-north-1). Also check your plan type and spend limit in AWS Settings >
  Billing. A spend limit can pause the project if it is exceeded.

## 10. Deployment steps for you (Claude does none of these)

### A. This dashboard's stack (`infra/`)

1. Sign in: `aws login`. Confirm your Region is eu-north-1 and check your spend limit in AWS Settings > Billing.
2. In `infra/`, run `terraform init` (only needed if providers changed), then `terraform plan`. Check that the
   plan only **adds or updates resources named `sleepless-twin-*`** and the IAM statements in section 5. It
   must not change any `personal-ai-*` resource. Stop if it does.
3. Run `terraform apply`. This also redeploys the telemetry, ingest and costs Lambdas with the new code. That
   includes the Phase 2 fix that closes runs where the tower never woke.
4. Set the deny-word parameter to the PC's host name, in the AWS console or with
   `aws ssm put-parameter --overwrite`. It stays out of git and Terraform state.
5. Check the result:
   - Within 2 minutes `live.json` shows a `home.heartbeat` event while the PC runs, even with no run open.
   - The run left open since 2026-12-13 closes on the first poll and appears in `runs/index.json`.
   - Submit a test job: the dashboard shows the skip decision, then the job on the home bench.
6. Cost check after a few days: the AWS Billing and Cost Management console shows no unexpected
   `sleepless-twin` charges.

### B. In-cluster exporter (optional, after A)

Once the SQLite path is removed, re-apply the exporter manifests from `exporter/k8s/` the way you did
before. It then reports only pods, KEDA, vLLM and the GPU node. Skip this if you don't run the exporter.

### C. Platform repo changes (optional; the dashboard works without them)

These make three inferred facts observable. All are for you to make in `My sleepless slaves` or
`Home-node`. Each value is fixed, so the dashboard could publish it as is.

| Repo | File | Change | Dashboard gain |
|---|---|---|---|
| My sleepless slaves | `services/wake_lambda/handler.py` `handle_scheduled_prewarm` | `logger.info("Scheduled pre-warm skipped: home node online")` before the early return | "Pre-warm skipped" becomes observed |
| My sleepless slaves | `services/wake_lambda/handler.py` `handle_submit_job` | `logger.info("Wake skipped: home node online")` in the `online is True` branch | The skip no longer depends on parsing `online=` |
| Home-node | its job-record update on forward | `SET forward_reason = :r` (`alias`, `context` or `laya`) | Forward reasons in Live |
| Home-node + `services/ai_worker/worker.py` | final status update | `SET executed_by = :e` (`home` or `cloud`, never the host) | Executor becomes observed |

After a platform change, tell me which lines changed and I'll add their fixed phrases to the ingest filter
(another `infra/` change for you to apply).
