# Plan: home PC as primary worker

Status: proposal, 2026-12-11. Nothing is built yet. Each phase ends with `pnpm test`, `pnpm build`,
`uv run --group dev pytest` in `telemetry/` and `exporter/`, a summary, and a stop for your go-ahead.

## Context

The platform merged PRs #1 and #2 on 2026-12-10 and applied them live in eu-north-1. The home PC (RTX 4070
8 GB, Ollama llama3, Laya on CPU) now consumes the workflow queue. AWS compute starts only when the PC is
offline or paused, when a job is forwarded as `needs_big`, or when a queue-age alarm fires. DynamoDB replaces
SQLite as the job store and holds leases and heartbeats.

The dashboard still shows "every submit wakes the tower". Its job-step telemetry reads a SQLite file that
live no longer writes. This plan extends the desk, schematic, teardown, tour, samples, telemetry and costs.
Every existing component stays.

## Facts checked against code (source → value)

These are the values that go into `web/src/model/timings.ts` `CONFIG`, each with its source file named:

| Value | Source | Checked |
|---|---|---|
| `heartbeatSeconds` 30 | `docs/home-node-contract.md` §9; Home-node README | ✓ |
| `heartbeatStaleSeconds` 90 | `services/wake_lambda/jobs_api.py` `HOME_NODE_STALE_SECONDS`; `terraform/dev/variables.tf` `home_node_stale_seconds` | ✓ |
| `workflowAlarmSeconds` 600, `gpuAlarmSeconds` 300 | `terraform/dev/variables.tf`; `terraform/modules/serverless_wake/main.tf` (period 60, 1 eval, `>=`, missing = notBreaching) | ✓ |
| `workflowLeaseSeconds` 120, `gpuLeaseSeconds` 180, `keepaliveSeconds` 30 | `services/ai_worker/worker.py` `WORKFLOW_LEASE_SECONDS`, `GPU_LEASE_SECONDS`, `KEEPALIVE_INTERVAL_SECONDS` | ✓ |
| `sqsWaitSeconds` 20 | `services/common/config.py` `SQS_WAIT_TIME_SECONDS`; `k8s/orchestrator/orchestrator.yaml` | ✓ |
| `payloadOffloadKB` 64 | `services/wake_lambda/handler.py` `PAYLOAD_OFFLOAD_BYTES = 64 * 1024` | ✓ |
| `jobTtlDays` 30 | `services/common/dynamodb_job_store.py` `ttl_days=30` | ✓ |
| `homeMaxContext` 8192 | Home-node README `LOCAL_MAX_CONTEXT` | ✓ |
| `jobReadThrottle` 20/40 | `serverless_wake/variables.tf` `job_read_throttling_*` (other routes stay 5/10) | ✓ |
| `homeBudgetSeconds` 480 | Home-node README "within 480 s"; contract §4 "about 8 minutes" | ✓ |

## Where the brief and the code differ (I'll follow the code)

1. **"Pre-warm skipped" is not a log line.** It is only in the Lambda's response body. The logs show
   `Handling EventBridge scheduled pre-warm`, then `Home node online=True nodes=[…]`, and no
   `Triggering StartInstances`. Live will infer "skipped" from that sequence within one invocation, and mark
   it `inferred`. I'll write a one-line platform proposal for an explicit log line.
2. **`Home node online=%s nodes=%s` carries node names.** It also runs on every submit, not only at pre-warm.
   Ingest keeps only `online=(True|False)` through a fixed regex. The subscription phrase is
   `Home node online`, and the rest of the line is dropped.
3. **`CloudWatch alarm %s is in state %s` carries the alarm name.** Ingest maps the name's `workflow`/`gpu`
   suffix to the queue and never publishes the name. An `ALARM` line gives `alarm.state` plus
   `lambda.invoked{action: alarm_wake}`.
4. **The forward reason (`alias | context | laya`) is only in the step's `output_json`.** We must not read
   that, so in Live `job.forwarded` has no reason. The reason appears in samples only. Proposal: the home
   node also writes `forward_reason` on META. That is a Home-node repo change, for you to make.
5. **`executed_by` is only in the S3 result,** which we don't read. Live `executedBy` is `inferred`:
   - `cloud` if a `cloud-*` lease or a `step_gpu_dispatch` step was seen,
   - `home` if a `home-*` lease was seen,
   - otherwise `home` while the tower was stopped for the whole job.

   Leases last seconds to about 2 minutes, so a 1-minute poll often misses them. Proposal: an `executed_by`
   attribute on META.
6. **gsi1 projects ALL attributes,** including `payload_json` and `result_json`. Every Query must carry a
   `ProjectionExpression`, and a test will enforce that. Two attributes are reduced inside the reader and
   their raw values never leave it:
   - `result_ref` contains the bucket name, which includes the account id. It becomes a bool.
   - `lease_owner` contains the PC's host name. It becomes `home|cloud`.
7. **The cloud GPU lease owner is `cloud-<host>-<uuid8>-gpu`.** It still starts with `cloud-`.
8. **`ingress.read` has no public-safe source today.**
   - `Received event: … route=GET /jobs/<uuid>` carries the job id, and it is already on the never-use list.
   - `Authorized caller=` carries the client name.
   - Per-route API Gateway metrics need detailed metrics, which cost extra.

   So reads are sample-only, and Live leaves the route lights dark.
9. **Gateway routes now:**
   - `$default` (`POST /jobs`, `POST /wake`, `GET /status`, `GET /health`),
   - `GET /jobs/{job_id}` and `GET /jobs/{job_id}/result` with their own 20/40 throttle,
   - `ANY /orchestrator/{proxy+}` when enabled. Phase 2 checks whether dev enables it.

   Auth: per-client `X-API-Key` (sha256-hashed keys, optional IP allowlist), checked in the Lambda. There is
   still no API Gateway authoriser resource, so the copy will say "the key is checked inside the switch".
10. **Watchdog:**
    - With DynamoDB, workflow messages in flight are not counted; visible ones still are.
    - The GPU queue counts fully.
    - Also counted: active `cloud-*` leases and PENDING outbox events.
11. **The `2 s` in `teardown-parts.md`** is the SQS receive wait. It is now 20 s. Separately, clients poll
    `GET /jobs/{id}` at 2 s rising to 10 s; that is a different thing, and the copy will keep the two apart.
12. **`JOB_STORE_TYPE` defaults to `sqlite`** in `config.py`. Live gets `dynamodb` from the deploy script.
    You say live uses DynamoDB; Phase 6 confirms it read-only before the exporter's SQLite path is retired.

## Phase 1: Model (no visuals)

**Files:** `web/src/model/{events,state,reduce,timings,tickets}.ts`, `model.test.ts`, `telemetry/twin/events.py`,
`telemetry/twin/redact.py`, and the telemetry tests.

**Events.** Each is added to both `EVENT_KINDS` and `SCHEMA`, with allowlisted values only:

| Kind | Data |
|---|---|
| `home.heartbeat` | `online: bool`, `accepting: bool`, `nodes: int` (0–9) |
| `job.leased` | `owner: home\|cloud\|none`, `queue: workflow\|gpu`. `none` means released or expired; a takeover is a new owner. |
| `job.forwarded` | `reason: alias\|context\|laya` (optional) |
| `alarm.state` | `queue: workflow\|gpu`, `state: OK\|ALARM\|INSUFFICIENT_DATA` |
| `ingress.read` | `route: job\|result`, `count: int` |
| `lambda.invoked` | `action` gains `skip_wake` and `alarm_wake` |
| `job.finished` | gains `executedBy: home\|cloud` |
| `job.dequeued`, `laya.gate`, `job.generate`, `laya.verify` | optional `at: home\|cloud`. Default `cloud`, so old recordings still replay. |

**State.**
- `JobLocation` gains `home` (intake on the home bench), `homeLaya` and `homeModel`.
- `JobStep` gains `forwarding`.
- `HELD_AT.workflow` gains all three home locations.
- `JobView` gains `lease?: { owner: "home" | "cloud"; at }` and `executedBy?`.
- `WorldState` gains:
  - `home: { state: offline|online|paused|busy, since, accepting, lastSeen, confidence }`. `busy` is derived from a named job at a home location.
  - `alarms: { workflow, gpu }: { state, since }`
  - `pulses.ledger`, `pulses.decision: { kind: wake|skip|alarm, at }`, `pulses.prewarmSkipped`
  - `counters.byExecutor: { home, cloud }`
  - `runtime.homeMs`

**Reducer rules.** They stay idempotent and order-tolerant:
- A home-located job never moves to `crate` except via `job.finished`.
- `job.forwarded` moves `home*` to `gpuQueue`.
- `alarm_wake` sets the decision pulse only.
- The tower still moves only on `cp.state`.
- Ledger pulses fire on the ingress job record, lease, step, forward, finish and heartbeat.

**Tests to add:**
- A job is at exactly one location after every event, in every scenario.
- A forwarded job's hops go `home… → gpuQueue`, never `home… → crate`.
- `alarm_wake` and an alarm-caused `cp.state: pending` never occur without a prior `alarm.state: ALARM` for that queue.
- Shuffled event order gives the same final state for commutative kinds.
- `namedPerQueue` never double-counts a home-held message.
- `redact` drops node names, IAM user names and the table name. `redact` gets three new scanner rules, built from patterns kept in this repo:
  - `home-<host>-<hex8>` and `cloud-<host>-<hex8>` owner ids,
  - the `personal-ai-home-worker` and `personal-ai-jobs` names,
  - `HEARTBEAT#`/`JOB#` key shapes.

  The PC's actual host name is never committed. It goes in an optional SSM-held deny-word parameter, checked at publish.

## Phase 2: 2D schematic, inspector, content

- **`schematicLayout.ts`:**
  - Add a district `home` "Home · off AWS" with `homeNode`, `homeLaya` and `homeModel`.
  - Add a district `state` "State" with `ledger`, `workflowAlarm` and `gpuAlarm`.
  - WIDE: home goes to the right of the archive, state below the always-on row.
  - TALL order: always → queues → home → cp → gpu → archive.
- **`Schematic.tsx`:**
  - Draw the cross-boundary links: workflow → home, home → s3, home → gpuQueue, and home ⇢ lambda (wake signal, dashed).
  - Add text state lines, for example "Home PC: online, accepting · last seen 12 s" and "Workflow alarm: OK · oldest 0 s / 600 s".
- **`components.ts`:**
  - Add new `ObjectId`s: `homeNode`, `homeLaya`, `homeModel`, `ledger`, `workflowAlarm` and `gpuAlarm`. Each gets plain and engineer copy plus a `live` line.
  - Fix the stale entries: gateway routes and key, lambda (64 KB, heartbeat check, alarm path), clock (skipped while home online), watchdog (cloud-only leases and outbox; home-held messages ignored) and queues (20 s receive wait).
- **`captions.ts`:** captions for every new kind and action.
- **`docs/component-spec.md`:**
  - New rows in the object table.
  - Freshness by source: heartbeat poll ≤ 60 s, alarm EventBridge seconds, DynamoDB job poll ≤ 60 s (source timestamps kept).
  - The "Not yet covered" list without the authoriser note. Add `ingress.read` and the forward reason.
- **README:** update "observed vs inferred".
- **Tests:** extend `schematic.test.ts` (no overlaps, every location has a box, tall order).

## Phase 3: 3D desk

Reuse the `kit.tsx` primitives throughout.

- **Home station:** its own mat off the front-right edge, about `[9, 0, 10]`, labelled "Home · off AWS".
  - A small tower with a visible GPU card.
  - A heartbeat LED that blinks every `heartbeatSeconds`.
  - A Laya bench slot (CPU) and an Ollama/llama3 slot (GPU).
  - States: offline (dark), online (green blink), paused (amber tag "paused"), busy (ticket on bench).
- **Belts (`routes.ts`):**
  - A long belt from the workflow tray leaving the desk to the station.
  - A return belt from the station to the crate.
  - A forward belt from the station to the GPU tray.
- **Cables:** a `home` signal rail from the station to the relay (`POST /wake`).
- **Ledger:** a card-index cabinet beside the relay, always lit, pulsing on writes.
  - A "heartbeat" drawer card that the home LED updates.
  - Lease tags clipped on tickets, one colour for home and one for cloud.
- **Alarm bells:** one per tray, with an age gauge toward 600 s / 300 s. On ALARM a bell rings and its signal
  runs bell → rail → relay → tower.
  - The gauge reads the oldest named or anon ticket's age in that queue. It is marked inferred, because
    polling the real metric would cost about $0.86/month.
- **Relay:** after filing a ticket it glances at the ledger, then either sends the tower pulse or shows a "skip: home online" flag.
- **Arch:**
  - Two read-route lights; they stay dark in Live (see 8).
  - A "key" badge.
- **Clock:** with the home PC online, the pre-warm pulse stops at the relay with "skipped".
- **Tower, GPU:** unchanged. The watchdog copy is updated.
- **Tests:** extend `routes.test.ts` (new belts connected, the home → crate path avoids the AWS desk, the
  forward path ends at the GPU tray) and `signals.test.ts` (alarm and home rails).

## Phase 4: Sample replays and tour

**`scenarios.ts`:**
- `submitViaApi` gains a heartbeat-check step: `lambda.invoked{skip_wake}` while home is online, `wake` otherwise.
- Existing cloud samples get a stale or paused heartbeat first.

New samples:
1. `home-handles`
2. `home-forwards` (laya → `needs_big`, wake via `/wake`, cold GPU)
3. `home-offline`
4. `home-paused`
5. `alarm-rescue` (home leases, goes silent, the lease expires after 120 s, the gauge reaches 600 s with the wait compressed and marked, then the alarm wakes the tower and the cloud takes the lease)
6. `prewarm-skipped`
7. `retries-queued` (1/3 and 2/3 return to the inbox stamped; 3/3 → DLQ)

**`SAMPLE` additions, labelled sample-only:**
- `homeLayaSeconds`, `homeGenerateSeconds`, `homeVerifySeconds`
- `homeOllamaLoadSeconds`, for when the model was unloaded after 5 min

**Tour:** stops for the home station, the heartbeat decision, the ledger and leases, the alarm safety net, and
"the cloud stays asleep". Update `tour.test.ts`.

## Phase 5: Teardown

**`assemblies.ts` / `docs/teardown-parts.md`:**
- **Home station:**
  - Laya CPU
  - RTX 4070 8 GB + Ollama llama3
  - Heartbeat loop
  - Lease keepalive
  - Forwarding rules (`coding` alias, context > 8192, Laya `P(needs_big) ≥ 0.5–0.6` by job type, 480 s budget)
  - VRAM auto-pause (< 6000 MiB free)
- **Ledger:**
  - The five item kinds
  - 30-day TTL
  - The lease condition in plain words
  - On-demand billing
  - gsi1
- **Alarms:**
  - `ApproximateAgeOfOldestMessage` Maximum, 60 s, 1 period, ≥ threshold
  - Action: invoke the Lambda directly
- **Stale facts corrected:** 64 KB, per-client key, 20 s receive wait, route list, watchdog, pre-warm, and the
  "Corrections" table.

## Phase 6: Telemetry and infra (plan, cost, your approval before any apply)

**Recommendation: poll DynamoDB from the telemetry Lambda, not the exporter.**

| | Telemetry Lambda (recommended) | In-cluster exporter |
|---|---|---|
| Works while EC2 sleeps (most home jobs) | Yes | No: it misses exactly the new home path |
| Latency | ≤ 60 s; events keep source timestamps | ~2 s |
| New moving parts | One reader module, IAM on one table | Exporter rewrite, IAM on the platform's node role |
| Platform changes | None | Changes the platform's cluster |

**Additions (dashboard infra only):**
- **Poll, every minute:**
  - Query `pk=HEARTBEAT` → `home.heartbeat` (count only).
  - Query `gsi1` with `gsi1sk >= now-2h` and a ProjectionExpression → META diffs give `job.leased`, `job.finished`, `executedBy` and `queued` retries.
  - For changed jobs, Query `pk=JOB#id, begins_with(sk, STEP#)` projecting `step_id, attempt, state, started_at, completed_at`.
- **EventBridge rule** on `aws.cloudwatch` "CloudWatch Alarm State Change", prefix-matched to the two `…-queue-age-wake` alarms → `alarm.state`.
- **Log subscription:** add the phrases `Home node online`, `CloudWatch alarm` and `Handling EventBridge scheduled` (the last is already there).
- **IAM (telemetry role):**
  - `dynamodb:Query` on the table ARN and `…/index/gsi1`, found with `data "aws_dynamodb_table"` by name.
  - `ssm:GetParameter` on the job-salt parameter, for pseudonyms.
  - Nothing on platform resources is modified.

**Cost estimate**, at about $0.14 per million read units, eu-north-1 on-demand; I'll confirm the rate with the Pricing API:

| Item | Monthly |
|---|---|
| Heartbeat query: 1,440/day, 0.5 RRU each, eventually consistent | ~$0.003 |
| gsi1 query: 1,440/day. 0.5 RRU when idle; inline payloads can make a busy window several RRU | $0.01–0.25 |
| Step queries: only for changed jobs | < $0.01 |
| Alarm rule: AWS service events | $0 |
| Extra log lines | ~$0 |
| **Total added** | **< $0.30** |

I'll measure the actual DynamoDB and CloudWatch alarm charges (2 × $0.10 unless covered by free tier) with
Cost Explorer before quoting them in the floor.

**Exporter:** retire its SQLite path. Keep it only for pods, KEDA, vLLM, node join and the Cluster Autoscaler,
which DynamoDB can't see.

**Costs (`costs.py`, `Ledger.tsx`):**
- Add DynamoDB and CloudWatch groups.
- Add the floor parts, measured.
- Add the estimate "Cloud time avoided by the home PC" = home-executed jobs × sample cold start × list rate, plus pre-warms skipped. It is labelled an estimate, never billed.
- Exclude skipped pre-warms from "Morning wakes with no GPU work".

## Observed / inferred / sample-only (new objects, target end state)

| Object | Live | Notes |
|---|---|---|
| Home heartbeat LED and state | Observed (poll ≤ 60 s) | Count only, no names |
| Relay skip/wake decision | Observed (log) | Online boolean only |
| Pre-warm skipped | Inferred (log sequence) | Proposal: explicit line |
| Ledger pulses | Inferred | From the events that imply writes |
| Lease tags | Observed when caught by the poll | Short leases are often missed |
| Ticket at home benches (Laya/model) | Inferred | From step state + lease owner |
| Forwarded to GPU tray | Observed (`step_gpu_dispatch`) | Reason sample-only |
| `executedBy` | Inferred | Proposal: META attribute |
| Alarm bell state | Observed (EventBridge) | |
| Alarm age gauge | Inferred | From the oldest ticket |
| Read-route lights | Sample-only | No safe source |
| Cloud time avoided | Estimate | Never billed |

## Verification per phase

`pnpm test`, `pnpm build`, and `uv run --group dev pytest` in `telemetry/` and `exporter/`. From Phase 2 on, I
also preview with the dev server (`.claude/launch.json`) and take screenshots: schematic wide and phone, each
new sample, and the tour.
