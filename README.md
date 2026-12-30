# Insomniac Daemons Dashboard

An interactive isometric dashboard of the scale-to-zero AI platform on AWS ("Insomniac Daemons").

**Live site:** https://daemons.youssof-karhani.com/

- Brief: [docs/brief.html](docs/brief.html)
- Design direction (Phase A): [docs/design.html](docs/design.html)

## Status: live, connected to AWS

The site reads real, read-only telemetry from the platform. Sample traces, built from configuration timings and placeholder durations (`web/src/model/timings.ts`), are used for the tour and the sample replays, and the UI labels them as samples.

- **Live**: the platform's current state and cost, including home PC state (Phase 6), updated about once a minute. Still to be deployed: the in-cluster exporter (Phase D).
- **Replay**: 14 sample runs, with timeline, speed, stepping and captions. Home-primary: home PC handles it, home forwards a big job, home PC offline, home PC paused, home stalls and the alarm rescues, pre-warm skipped, retries stay queued. Cloud fallback (each opens with a stale heartbeat): cold GPU job, LAYA reject, decision-only, verification failure, retries to DLQ, pre-warm with no work, warm second job.
- **Explore**: click or Tab through any object for a plain-language and an engineering explanation.

## Run

```bash
cd web
pnpm install
pnpm dev        # http://localhost:5173
pnpm test       # reducer, scenario invariants, replay seek
pnpm build
```

## How it works

```
DashboardEvent[] ──> reduce() ──> WorldState ──> scene objects ease toward it each frame
   (AWS telemetry or           (pure, idempotent,     (procedural boxes in web/src/scene)
    sample traces)              shared by Live and Replay)
```

- `web/src/model/`: event schema, reducer, replay timeline (long waits compressed and marked).
- `web/src/data/scenarios.ts`: sample trace generator.
- `web/src/scene/`: procedural isometric kit and every object.
- `web/src/content/`: inspector copy and captions. Public-safe: no IDs or URLs.

## Phase C: real telemetry (deployed)

```
EventBridge (EC2 state, Spot warning, GPU launch failure) ─┐
EventBridge schedule, 1 min (queues, GPU group, latch) ────┼─> Lambda telemetry ─> DynamoDB (events, runs)
                                                           │      (concurrency 1)  └─> S3 live.json, runs/*.json
EventBridge schedule, daily ──> Lambda costs (Cost Explorer, Pricing API) ───────────> S3 costs.json
                                                                       CloudFront (GET only, CORS) ─> site
```

- `telemetry/`: Python 3.12 Lambdas. Every published document passes an allowlist and a scanner that blocks ARNs, account ids, resource ids, IPs and URLs (`twin/redact.py`).
- `infra/`: Terraform for the dashboard's own resources. Platform resources are only looked up by name; none are modified.
- A *run* is one wake session of the control plane.
- What is observed vs inferred today: control-plane and GPU instance states, queue depths, GPU group capacity and launch lock are **observed**. Pod readiness is **inferred** (40 s after the host runs). Jobs, under pseudonyms, come from the wake Lambda's log and the platform's DynamoDB jobs table (`twin/jobs.py`). KEDA and vLLM need the in-cluster exporter (Phase D) and are not shown live.
- **Since 2026-12-10 the home PC is the platform's primary worker** and AWS compute is the fallback (see [docs/home-primary-plan.md](docs/home-primary-plan.md)). The dashboard models it as follows:
  - **Observed** (Phase 6, deployed): the home PC's heartbeat (online, accepting, node count, never names), the wake switch's skip-or-wake decision, alarm state changes, lease owners as home/cloud when the poll catches them, forwards to the GPU queue.
  - **Inferred**: "pre-warm skipped", which machine executed a job, ledger write pulses, where a job is on the home bench, the alarm bells' age gauges.
  - **Sample-only**: status and result reads at the front door, the reason a job was forwarded, home inference durations.
  - A run in which the tower never woke (the home PC did the work) closes after 15 quiet minutes with empty queues.
  - Heartbeats are stored only when they change, so each new run starts with the reading in force, and `live.json` always carries the current one.
- While AWS sleeps, Live offers "Watch a job run" (a sample, labelled as one) and the guided tour.
- Link previews: the `og:` tags in `web/index.html` hold the site's absolute URL and `web/public/og-image.png` (1200×627). Update them if the site moves.
- Freshness depends on the source: EC2 state changes arrive in seconds; queue counts and GPU group size are polled each minute, so up to about 75 s behind. Each object's inspector says which applies.
- Per-object contract (source, states, freshness, connections, fallback): [docs/component-spec.md](docs/component-spec.md).

### Local check without AWS

```bash
cd telemetry && uv run --group dev pytest
uv run --group dev python scripts/make_fixture.py ../web/public/dev-data
cd ../web && pnpm dev --mode fixture   # Live and Replay read the fixture files
```

### Deploy (needs AWS credentials; creates resources)

```bash
cd infra
terraform init
terraform plan -out dashboard.plan
terraform apply dashboard.plan
```

Then build the site with `VITE_TWIN_DATA_URL` set to the `data_base_url` output, and add the site's origin to `allowed_origins`.

The ingest Lambda (Phase D) refuses all input until its two secrets are set. Set each once with a random value; Terraform never holds them:

```powershell
foreach ($n in (terraform output -json ingest_secret_params | ConvertFrom-Json)) { $b = New-Object byte[] 48; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); aws ssm put-parameter --name $n --type SecureString --overwrite --value ([Convert]::ToBase64String($b).TrimEnd('=').Replace('+','-').Replace('/','_')) | Out-Null }
```

`terraform output ingest_url` is a write endpoint: it goes only into the exporter's configuration, never into the site or this repository. Expected running cost is well under $5/month (Lambda and EventBridge within free tier, CloudFront and S3 cents, Cost Explorer about $0.90 for three requests a day). Billed figures are shown as usage before credits, with credits on their own line.

## Phase D: application-level telemetry

- `telemetry/twin/ingest.py`: ingest Lambda (signed exporter batches, wake Lambda log lines). Deployed.
- Wake Lambda log subscription (seven fixed phrases). Deployed.
- Guided tour: 19 stops: a job the home PC handles while AWS sleeps, a forward to the GPU, the cloud's cold start and a LAYA rejection, the alarm safety net, and the asleep floor in the ledger (`web/src/content/tour.ts`). Works offline, labelled SAMPLE, respects reduced motion.
- 2D view: an SVG schematic from the same world state, chosen automatically without WebGL and offered as a toggle (`web/src/ui/Schematic.tsx`). State is written as text as well as colour.
- `exporter/`: read-only in-cluster exporter for pod, KEDA, vLLM, GPU node and autoscaler state. Job steps come from DynamoDB through the telemetry Lambda instead. Built and tested; the owner deploys it, see [exporter/README.md](exporter/README.md).
- Spec and as-built notes: [docs/phase-d-spec.md](docs/phase-d-spec.md).

```bash
cd exporter && uv run --group dev pytest   # exporter, end to end through ingest and telemetry
```

## Rules

See [CLAUDE.md](CLAUDE.md). The platform repository is read-only reference material.
