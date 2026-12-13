# Dashboard exporter (Phase D step 4)

A read-only pod on the control plane that tells the dashboard what AWS cannot see: pod, KEDA,
vLLM, GPU-node and autoscaler state, from the Kubernetes API. Spec:
[docs/phase-d-spec.md](../docs/phase-d-spec.md), section 3.

**Changed 2026-12-13:** it no longer reads job steps from the platform's SQLite job store. Since
2026-12-10 the platform keeps job state in DynamoDB, and most jobs run on the home PC while this
control plane sleeps. The telemetry Lambda reads them there instead (`telemetry/twin/jobs.py`). The
`jobs.db` hostPath mount is gone, so the namespace now enforces the `restricted` Pod Security profile.

- `exporter.py`: the whole program, standard library only. Runs from a ConfigMap on a stock
  `python:3.12-slim` image pinned by digest, so there is nothing to build or push.
- `k8s/`: namespace, read-only RBAC, Deployment. `kustomization.yaml` ties them together.
- `tests/`: Kubernetes diffing and sending, and end to end through the dashboard's real ingest and
  telemetry code.

## What it reads, and what it never reads

| Source | Read | Never read |
| --- | --- | --- |
| Kubernetes API (`get`, `list`) | Deployments in `personal-ai-infra` and `vllm-inference`; vLLM pods; nodes labelled `g5.xlarge`; autoscaler `TriggeredScaleUp` / `ScaleDown` events | secrets, configmaps, logs, anything writable |

## Effect on the platform

- Writes nothing to the cluster. Does not touch SQS, DynamoDB or the GPU group, so the idle
  watchdog is unaffected and it can never keep the platform awake.
- 25m CPU / 48 Mi requested, 100m / 96 Mi limit.

## Before deploying: test on a dev cluster

1. The pod starts (now under the enforced `restricted` profile) and logs `dashboard exporter started`.
2. While the GPU path runs, the dashboard's `live.json` shows pod, KEDA and vLLM events, with
   `exporterAt` updating every minute.
3. With both queues empty, the tower still stops after 30 idle minutes.

## Deploy (owner)

Run from this repository with `kubectl` pointed at the cluster (for example through the
usual SSM port forward). The Secret holds the ingest URL and the HMAC key; neither is ever
committed.

```powershell
kubectl create namespace sleepless-twin --dry-run=client -o yaml | kubectl apply -f -
```

```powershell
kubectl -n sleepless-twin create secret generic twin-exporter --from-literal=INGEST_URL="$(terraform -chdir=infra output -raw ingest_url)" --from-literal=HMAC_KEY="$(aws ssm get-parameter --name /sleepless-twin/ingest-hmac --with-decryption --query Parameter.Value --output text)"
```

```powershell
kubectl apply -k exporter
```

Turn it off: `kubectl -n sleepless-twin scale deploy/twin-exporter --replicas=0`.
Remove it: `kubectl delete -k exporter` and `kubectl delete namespace sleepless-twin`.
Rotate the key: write a new value to the SSM parameter, recreate the Secret, then
`kubectl -n sleepless-twin rollout restart deploy/twin-exporter`.

## Tests

```powershell
cd exporter; uv run --group dev pytest
```
