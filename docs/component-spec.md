# Component and telemetry spec

The contract between each object in the dashboard and the platform it represents. If the code and this
document disagree, the code is wrong or this document is out of date; fix whichever it is.

Code that implements it:

| Concern | File |
| --- | --- |
| Event kinds and allowed data | `telemetry/twin/events.py` (server), `web/src/model/events.ts` (client) |
| Collection | `telemetry/twin/normalize.py` (EventBridge), `telemetry/twin/poll.py` (1-minute poll) |
| Run grouping | `telemetry/twin/runs.py` |
| What is public | `telemetry/twin/redact.py`, `telemetry/twin/publish.py` |
| State from events | `web/src/model/reduce.ts` |
| Inspector copy and freshness | `web/src/content/components.ts` |

Checked against the live account on 2026-11-18: control plane `t3.medium`, GPU group 0–1 `g5.xlarge`,
one 50 GB gp3 model-cache volume, four queues present.

**Since 2026-12-10 the home PC is the primary worker** (platform `main`, PRs #1 and #2; read from
`docs/home-node-contract.md`, `services/wake_lambda/`, `services/ai_worker/worker.py`,
`services/control_plane/idle_watchdog.py` and `terraform/`). AWS compute starts only when the PC is offline
or paused, when it forwards a `needs_big` job, at a pre-warm with the PC offline, or when a queue-age alarm
rings. DynamoDB holds job state, leases and heartbeats. Plan and status: [home-primary-plan.md](home-primary-plan.md).

## Rules that apply to every object

1. **Animation follows events.** An object changes only when `reduce()` applies an event. Live and
   Replay use the same reducer, so a recorded run plays exactly as it was observed.
2. **Observed vs inferred.** Every event carries `confidence`. Inferred state is drawn dashed or pulsing,
   and the inspector says so.
3. **Not observed means not animated in Live.** Objects with no live source stay at rest in Live and say
   so in the inspector. Sample runs (labelled SAMPLE) may animate them.
4. **Idempotent and order-tolerant.** Events are applied by id once, sorted by source time.
5. **Public-safe.** Published files contain only allowlisted event data; a scanner rejects ARNs,
   12-digit numbers, resource ids, IPs, URLs, job UUIDs, lease owner ids (`home-…`/`cloud-…`), `executed_by`
   values, the home worker's IAM user, the jobs table name, job-table keys (`JOB#`, `STEP#`, `HEARTBEAT`, …)
   and run-time deny words such as the home PC's host name, which is never committed (`assert_public_safe`).
   The home PC is published as "home PC" and as counts only.
6. **Health.** `live.json` carries `generatedAt`. Older than 3 minutes shows "telemetry stale", never
   "asleep".

## Freshness by source

| Source | How | Lag in Live |
| --- | --- | --- |
| EC2 state change (tower, GPU), Spot warning, GPU launch failure | EventBridge rule to the telemetry Lambda | Seconds |
| Queue counts (4 queues) | `GetQueueAttributes` every minute (approximate counts) | Up to about 75 s |
| GPU group desired capacity, launch lock | `DescribeAutoScalingGroups` every minute | Up to about 75 s |
| Model-cache volume attachment | `DescribeVolumes` by Name tag every minute | Up to about 75 s |
| Catch-up for missed EC2 events | Same 1-minute poll | Up to about 75 s |
| Pre-warm, accepted jobs, wake, stop guard | Wake Lambda log subscription to the ingest Lambda (five fixed phrases) | Seconds |
| Wake decision (skip while home online), alarm wake | *Built 2026-12-13, live once you deploy it:* two more fixed phrases on the same subscription (`Home node online`, `CloudWatch alarm`); only the yes/no and the queue are kept | Seconds |
| Home PC heartbeat | *Built 2026-12-13, live once you deploy it:* DynamoDB Query `pk=HEARTBEAT` in the 1-minute poll; online, accepting, node count | Up to about 2.5 min (90 s stale rule + poll) |
| Job steps, leases, executor | *Built 2026-12-13, live once you deploy it:* DynamoDB Query on `gsi1` (recent jobs, named attributes only) plus step items of changed jobs, in the 1-minute poll; events keep the source timestamps | Up to about 75 s |
| Queue-age alarm state | *Built 2026-12-13, live once you deploy it:* EventBridge "CloudWatch Alarm State Change", matched by name prefix | Seconds |
| Pod readiness | Inferred 40 s after the tower is `running` | Not a measurement |
| Publication | `live.json` cached 5 s at CloudFront; the page polls every 10 s | Adds up to 15 s |
| Costs | Cost Explorer and Pricing API, daily at 06:15 UTC | Up to a day; billed data itself lags up to 24 h |

## Objects

States are `WorldState` fields. "Live" says what the deployed telemetry feeds today.

| Object (scene) | AWS / platform | States shown | Driven by | Live | Connections drawn | Fallback |
| --- | --- | --- | --- | --- | --- | --- |
| Desk clock | EventBridge 06:55 pre-warm, skipped while the home PC is online | pulse; "skipped" | `ingress.prewarm`, then `lambda.invoked` `skip_wake` | Tick observed, seconds (wake Lambda log); skipped is inferred from the same invocation | signal to relay (stops there when skipped) | Rest |
| Arch | API Gateway HTTP API: `$default` (`/jobs`, `/wake`, `/status`, `/health`), `GET /jobs/{id}`, `GET /jobs/{id}/result`, `/orchestrator` proxy; per-app key checked in the Lambda | route light pulse, key badge | `ingress.request`, `ingress.read` | Observed for accepted jobs, seconds (wake Lambda log); reads, `/status`, `/health` not shown (no public-safe source) | ticket to relay | Rest |
| Relay | Wake Lambda | pulse; decision: wake, skip (home online), alarm wake | `lambda.invoked` | Observed, seconds (its own log: enqueue, wake); skip and alarm wake planned (Phase 6) | ticket to inbox, ledger glance, signal to tower | Rest |
| Ledger cabinet | DynamoDB jobs table (on-demand) | pulse on writes; lease count | events that imply a write | Inferred (from those events) | beside the relay | Rest |
| Lease tags | `lease_owner` on the job record (reduced to home / cloud) | tag on a ticket while leased | `job.leased` | Planned (Phase 6), observed when the poll catches the lease | on the ticket | No tag |
| Inbox alarm bell | CloudWatch alarm, oldest workflow message ≥ 600 s | OK, ALARM, no data; age gauge | `alarm.state`; gauge from the oldest ticket | State planned (Phase 6); gauge inferred | signal to relay, then tower | OK |
| GPU tray alarm bell | CloudWatch alarm, oldest GPU message ≥ 300 s | as above | as above | as above | as above | OK |
| Home station | Home PC (Windows 11, RTX 4070 8 GB), off AWS | offline, online, paused, busy; heartbeat LED | `home.heartbeat`, home locations | Planned (Phase 6): heartbeat polled | belts from the inbox, to the archive and to the GPU tray; signal rail to the relay | Offline (inferred) |
| Home LAYA slot | LAYA on the PC's CPU | triage, verify, routing | `laya.gate`, `laya.verify` with `at: home` | Planned (Phase 6), inferred from step records | on the home bench | Rest |
| Home model slot | Ollama llama3 8B on the RTX 4070 | generating | `job.generate` with `at: home`; `job.forwarded` | Planned (Phase 6), inferred from step records; forwards observed, reason not | on the home bench; forward belt to the GPU tray | Rest |
| Inbox tray | SQS workflow queue | tickets (named in samples, unnamed from counts in Live) | `job.*`, `queue.depth` | Observed, polled | ticket to worker | Shows last count; stale banner |
| Inbox bin | Workflow DLQ | tickets | `job.dlq`, `queue.depth` | Observed, polled | — | As above |
| GPU tray | SQS GPU queue | tickets | `job.*`, `queue.depth` | Observed, polled | ticket to core; KEDA watches it | As above |
| GPU bin | GPU DLQ | tickets | `job.dlq`, `queue.depth` | Observed, polled | — | As above |
| Demand lever | KEDA ScaledObject | replicas 0/1, cooldown ring | `keda.scale` | Not observed (exporter) | signal to vLLM outline | Rest |
| Tower | EC2 + K3s control plane | stopped, pending, running, stopping | `cp.state` | Observed, seconds | hosts pods, LAYA, watchdog, autoscaler | Last known state; stale banner |
| Roof modules | Kubernetes pods | ready / not | `pods.ready` | Inferred | — | Drawn as inferred |
| Scanner gate | LAYA decision service | gate pass/reject/decision, verify pass/fail | `laya.gate`, `laya.verify` | Not observed (exporter) | ticket path worker, gate, GPU tray | Rest |
| Dial | Idle watchdog: waiting inbox messages, GPU queue, active `cloud-*` leases and pending outbox in the ledger; home-held messages ignored | idle since | `watchdog.idle` | Not observed; its effect is the tower stopping | signal to tower | Rest |
| Capacity arm | Cluster Autoscaler, GPU ASG desired | desired 0/1, who set it | `asg.desired` | Observed, polled (`by: observed`) | arm tower to cradle | Last known |
| Cradle and cassette | GPU ASG instance | none, launching, running, terminating, launch_failed; Spot warning | `gpu.instance`, `spot.warning` | Observed, seconds | cable to tower once joined | Last known |
| Latch | EC2 stop guard | locked / open | `guard.latch` | Observed, seconds (wake Lambda log) and polled | latch on cradle | Last known |
| Model drive | EBS gp3 50 GB model cache | attached / detached | `ebs.attached` | Observed, polled (volume attachment by Name tag) | docks to cassette | Last known; nothing emitted if the volume can't be identified |
| Model core | vLLM (qwen-general) | absent, pending, loading, ready | `vllm.state` | Not observed (exporter) | ticket to core | Rest |
| Crate | S3 results | pulse on result | `s3.result` | Not observed | ticket from core or gate | Rest |
| Terminal | SSM Session Manager | open / closed | `ssm.session` | Not observed | — | Rest |
| Platforms | VPC, two subnets, two AZs | static | — | Static | bridge between AZs | — |

The coder model's slot on the drive is shown as reserved, not loaded, until its weights are confirmed.

## Connection kinds

| Kind | Meaning | Drawn as |
| --- | --- | --- |
| Ticket | A request or job moving | Card travelling between anchors (`movers.tsx` Tickets) |
| Signal | A control action (wake, scale, stop) | Light pulse along a rail (`movers.tsx` Signals) |
| Attachment | An infrastructure dependency | Physical dock or cable (drive to cassette, cassette to tower) |
| Failure path | Retry or dead-letter | Ticket to the bin under its tray; red stamp |

## Lifecycle timings

| Phase | Figure | Source |
| --- | --- | --- |
| GPU start (autoscaler reacts to model ready) | 90–150 s by design, used by the samples; about 30 min when timed on 2026-12-13, including a 10 GB vLLM image pull | Platform architecture docs; platform fix of 2026-12-13 |
| Full cold start (everything asleep) | Tower boot and pod start, then KEDA poll, then GPU start; about 3.7 min in the samples | `fullColdStartSampleSeconds()`; replace with medians from recorded runs |
| KEDA poll / cooldown | 15 s / 120 s | `k8s/keda/scaledobject.yaml` |
| Autoscaler scale-down | 2 min unneeded | Cluster Autoscaler flags |
| Watchdog | 30 min idle | `idle_watchdog.py` |
| Home heartbeat / stale after | 30 s / 90 s | Contract §9; `jobs_api.py` `HOME_NODE_STALE_SECONDS` |
| Lease: workflow / GPU / renewal | 120 s / 180 s / 30 s | `worker.py` |
| Queue-age alarms: inbox / GPU | ≥ 600 s / ≥ 300 s, 60 s period, 1 period | `terraform/dev/variables.tf`, `serverless_wake/main.tf` |
| SQS receive wait | 20 s long polling | `services/common/config.py` |
| Payload offload | over 64 KB to S3 | `handler.py` `PAYLOAD_OFFLOAD_BYTES` |
| Home budget / local context | 480 s / 8192 tokens | Home-node README |
| Run closes without a cloud wake | 15 quiet minutes with empty queues | `telemetry/twin/runs.py` `QUIET_CLOSE_MS` |

## Costs

- **Usage** is Cost Explorer `UnblendedCost` excluding credits and refunds, so a credited month still
  shows what the platform used. Credits are shown on their own line.
- **By component** groups usage types: GPU compute, control-plane compute, disks, snapshots, data
  transfer, other. Disks and snapshots are charged whether the platform is awake or not.
- **Asleep floor** is what the platform costs per month with everything stopped: disk and snapshot
  charges averaged over the last 7 complete billed days (ending two days back, because Cost Explorer
  lags), times 30.4. Measured, not configured, so it follows volume and snapshot changes.
- **Morning wakes with no GPU work** is an estimate: recorded runs starting within 5 minutes of 06:55 UTC
  with no GPU time, priced at the tower's list rate.
- **Paid vs always on** (Replay) compares the run's GPU and tower time at list price with both running for
  the whole span. Disks are left out because they cost the same either way.

## Not yet covered

Planned in [phase-d-spec.md](phase-d-spec.md).

- Job identities and overlapping jobs in Live (needs the exporter; Live shows unnamed tickets from counts).
- KEDA, LAYA, vLLM, pods: exporter, Phase D, with owner approval.
- Gateway reads (`GET /jobs/{id}`, `/result`), `/status` and `/health`: their log lines carry job ids or app
  names, so they are not used. `ingress.read` appears in sample runs only.
- Why the home PC forwarded a job (`alias`, `context`, `laya`): it is only in the step's private output.
  Proposal for the owner: also write a `forward_reason` attribute on the job record (Home-node repo).
- Who executed a job: `executed_by` is only in the S3 result. Live derives it from the lease owner and the
  dispatch step (inferred). Proposal: an `executed_by` attribute on the job record.
- "Pre-warm skipped" has no log line of its own; it is inferred from the invocation's lines. Proposal: log
  `Scheduled pre-warm skipped` in `handle_scheduled_prewarm`.
- The real queue age (`ApproximateAgeOfOldestMessage`) is not polled (about $0.86/month); the bells' gauges
  are inferred from the oldest ticket.
