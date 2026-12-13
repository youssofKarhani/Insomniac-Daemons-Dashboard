"""Insomniac Daemons Dashboard in-cluster exporter (Phase D step 4).

Runs on the control plane, read-only. Reports what AWS cannot see: pod readiness,
KEDA's replica count, vLLM state, GPU node join and the Cluster Autoscaler's
decisions, from the Kubernetes API (get/list only).

Job steps used to come from the platform's SQLite job store. Since 2026-12-10 the
platform keeps job state in DynamoDB, where most jobs are done by the home PC while
this control plane sleeps; the telemetry Lambda reads them there (telemetry/twin/jobs.py).

Events go to the dashboard's ingest Lambda as HMAC-signed batches. Standard library
only, so it runs on a stock python image with no build step.

Spec: docs/phase-d-spec.md, section 3. Batch format: telemetry/twin/ingest.py.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
import os
import signal
import ssl
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Dict, List, Optional, Set

log = logging.getLogger("twin-exporter")

# ---- configuration ----------------------------------------------------------------

K8S_POLL_S = float(os.environ.get("K8S_POLL_S", "5"))
BATCH_S = float(os.environ.get("BATCH_S", "5"))
HEARTBEAT_S = float(os.environ.get("HEARTBEAT_S", "60"))
MAX_QUEUE = 2000
MAX_BATCH = 500

INFRA_NS = "personal-ai-infra"
INFERENCE_NS = "personal-ai-inference"
PLATFORM_DEPLOYMENTS = ("orchestrator", "ai-worker", "laya-service", "litellm")
VLLM_DEPLOYMENT = "vllm-inference"
VLLM_LABEL = "app=vllm-inference"
GPU_NODE_LABEL = "node.kubernetes.io/instance-type=g5.xlarge"

Event = Dict[str, Any]


def iso_ms(value: Optional[str]) -> Optional[int]:
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return int(dt.timestamp() * 1000)


def ev(kind: str, ts: int, key: str, data: Optional[Dict[str, Any]] = None, job: Optional[str] = None) -> Event:
    out: Event = {"kind": kind, "ts": int(ts), "key": key, "data": data or {}}
    if job:
        out["job"] = job
    return out


# ---- Kubernetes -------------------------------------------------------------------


class K8sClient:
    """Minimal in-cluster API client (get/list only)."""

    SA = "/var/run/secrets/kubernetes.io/serviceaccount"

    def __init__(self) -> None:
        host = os.environ["KUBERNETES_SERVICE_HOST"]
        port = os.environ.get("KUBERNETES_SERVICE_PORT", "443")
        self.base = f"https://{host}:{port}"
        self.ctx = ssl.create_default_context(cafile=f"{self.SA}/ca.crt")

    def get(self, path: str, **params: str) -> Dict[str, Any]:
        with open(f"{self.SA}/token", encoding="utf-8") as f:  # re-read: projected tokens rotate
            token = f.read().strip()
        url = self.base + path + ("?" + urllib.parse.urlencode(params) if params else "")
        req = urllib.request.Request(url, headers={"Authorization": f"Bearer {token}", "Accept": "application/json"})
        with urllib.request.urlopen(req, context=self.ctx, timeout=10) as r:
            return json.load(r)


def _ready(conds: List[Dict[str, Any]]) -> bool:
    return any(c.get("type") == "Ready" and c.get("status") == "True" for c in conds or [])


def k8s_snapshot(get: Callable[..., Dict[str, Any]]) -> Dict[str, Any]:
    """Current cluster facts the dashboard shows. Any read that fails leaves its field as None."""
    snap: Dict[str, Any] = {"podsReady": None, "vllmReplicas": None, "vllm": None, "gpuNode": None, "caEvents": []}

    def safe(fn: Callable[[], Any]) -> Any:
        try:
            return fn()
        except Exception as exc:  # noqa: BLE001
            log.warning("k8s read failed: %s", type(exc).__name__)
            return None

    deps = safe(lambda: get(f"/apis/apps/v1/namespaces/{INFRA_NS}/deployments"))
    if deps is not None:
        state = {d["metadata"]["name"]: d for d in deps.get("items", [])}
        snap["podsReady"] = all(
            n in state and (state[n].get("spec", {}).get("replicas") or 0) > 0
            and (state[n].get("status", {}).get("readyReplicas") or 0) >= (state[n]["spec"]["replicas"] or 0)
            for n in PLATFORM_DEPLOYMENTS
        )

    dep = safe(lambda: get(f"/apis/apps/v1/namespaces/{INFERENCE_NS}/deployments/{VLLM_DEPLOYMENT}"))
    if dep is not None:
        snap["vllmReplicas"] = int(dep.get("spec", {}).get("replicas") or 0)

    pods = safe(lambda: get(f"/api/v1/namespaces/{INFERENCE_NS}/pods", labelSelector=VLLM_LABEL))
    if pods is not None:
        live = [p for p in pods.get("items", []) if not p["metadata"].get("deletionTimestamp")]
        if not live:
            snap["vllm"] = "absent"
        else:
            p = max(live, key=lambda x: x["metadata"].get("creationTimestamp", ""))
            phase = p.get("status", {}).get("phase")
            if phase == "Running":
                snap["vllm"] = "ready" if _ready(p["status"].get("conditions")) else "loading"
            elif phase == "Pending":
                snap["vllm"] = "pending"
            else:
                snap["vllm"] = "absent"

    nodes = safe(lambda: get("/api/v1/nodes", labelSelector=GPU_NODE_LABEL))
    if nodes is not None:
        snap["gpuNode"] = any(_ready(n.get("status", {}).get("conditions")) for n in nodes.get("items", []))

    for path, reason, desired in (
        (f"/api/v1/namespaces/{INFERENCE_NS}/events", "TriggeredScaleUp", 1),
        ("/api/v1/events", "ScaleDown", 0),
    ):
        evs = safe(lambda: get(path, fieldSelector=f"reason={reason}"))
        for e in (evs or {}).get("items", []):
            if "cluster-autoscaler" not in str((e.get("source") or {}).get("component", "")) + str(e.get("reportingComponent", "")):
                continue
            if reason == "ScaleDown" and (e.get("involvedObject") or {}).get("kind") != "Node":
                continue
            ts = iso_ms(e.get("eventTime")) or iso_ms(e.get("lastTimestamp")) or iso_ms(e.get("firstTimestamp"))
            if ts:
                snap["caEvents"].append((f"{e['metadata']['uid']}|{e.get('count', 1)}", desired, ts))
    return snap


def k8s_events(prev: Dict[str, Any], snap: Dict[str, Any], now: int, seen_ca: Set[str]) -> List[Event]:
    """Events for what changed between two snapshots. None in either means unknown: no event."""
    out: List[Event] = []

    def changed(field: str) -> bool:
        return snap[field] is not None and snap[field] != prev.get(field)

    if changed("podsReady"):
        out.append(ev("pods.ready", now, f"k8s|pods|{snap['podsReady']}|{now}", {"ready": snap["podsReady"]}))
    if changed("vllmReplicas"):
        out.append(ev("keda.scale", now, f"k8s|keda|{snap['vllmReplicas']}|{now}", {"replicas": snap["vllmReplicas"]}))
    if changed("vllm"):
        out.append(ev("vllm.state", now, f"k8s|vllm|{snap['vllm']}|{now}", {"state": snap["vllm"]}))
    if changed("gpuNode"):
        out.append(ev("node.joined", now, f"k8s|node|{snap['gpuNode']}|{now}", {"joined": snap["gpuNode"]}))
    for uid, desired, ts in snap["caEvents"]:
        if uid not in seen_ca:
            seen_ca.add(uid)
            out.append(ev("asg.desired", ts, f"k8s|ca|{uid}", {"desired": desired, "by": "cluster-autoscaler"}))
    return out


# ---- sending ----------------------------------------------------------------------


def sign(key: bytes, body: bytes, now_ms: int) -> Dict[str, str]:
    ts = str(now_ms)
    return {"X-Twin-Timestamp": ts, "X-Twin-Signature": hmac.new(key, ts.encode() + b"." + body, hashlib.sha256).hexdigest()}


class Sender:
    """Batches events and POSTs them signed. Keeps unsent events across failures, up to a cap."""

    def __init__(self, url: str, key: bytes, post: Optional[Callable[[str, bytes, Dict[str, str]], int]] = None) -> None:
        self.url, self.key = url, key
        self.queue: List[Event] = []
        self.last_sent = 0.0
        self.backoff_until = 0.0
        self.backoff = 2.0
        self._post = post or self._http_post

    @staticmethod
    def _http_post(url: str, body: bytes, headers: Dict[str, str]) -> int:
        req = urllib.request.Request(url, data=body, method="POST", headers={"Content-Type": "application/json", **headers})
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                return r.status
        except urllib.error.HTTPError as e:
            return e.code

    def add(self, events: List[Event]) -> None:
        self.queue.extend(events)
        if len(self.queue) > MAX_QUEUE:
            dropped = len(self.queue) - MAX_QUEUE
            self.queue = self.queue[dropped:]  # oldest go; Kubernetes state is re-read on the next poll
            log.warning("queue full, dropped %d oldest events", dropped)

    def due(self, now: float) -> bool:
        if now < self.backoff_until:
            return False
        return (bool(self.queue) and now - self.last_sent >= BATCH_S) or now - self.last_sent >= HEARTBEAT_S

    def flush(self, now: float) -> bool:
        batch = self.queue[:MAX_BATCH]
        body = json.dumps({"v": 1, "events": batch}, separators=(",", ":")).encode()
        try:
            code = self._post(self.url, body, sign(self.key, body, int(now * 1000)))
        except Exception as exc:  # noqa: BLE001
            log.warning("send failed: %s", type(exc).__name__)
            code = 0
        if code == 202:
            del self.queue[: len(batch)]
            self.last_sent = now
            self.backoff = 2.0
            return True
        log.warning("ingest answered %s; retrying in %.0f s", code or "no response", self.backoff)
        self.backoff_until = now + self.backoff
        self.backoff = min(60.0, self.backoff * 2)
        return False


# ---- main loop --------------------------------------------------------------------


class Exporter:
    def __init__(self, k8s_get: Optional[Callable[..., Dict[str, Any]]], sender: Sender, now: Callable[[], float] = time.time) -> None:
        self.k8s_get, self.sender, self.now = k8s_get, sender, now
        self.k8s_prev: Dict[str, Any] = {}
        self.seen_ca: Set[str] = set()
        self.next_k8s = 0.0

    def poll_k8s(self) -> None:
        if self.k8s_get is None:
            return
        snap = k8s_snapshot(self.k8s_get)
        now_ms = int(self.now() * 1000)
        self.sender.add(k8s_events(self.k8s_prev, snap, now_ms, self.seen_ca))
        self.k8s_prev = {k: (snap[k] if snap[k] is not None else self.k8s_prev.get(k)) for k in ("podsReady", "vllmReplicas", "vllm", "gpuNode")}

    def tick(self) -> None:
        t = self.now()
        if t >= self.next_k8s:
            self.poll_k8s()
            self.next_k8s = t + K8S_POLL_S
        if self.sender.due(t):
            self.sender.flush(t)


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    url = os.environ["INGEST_URL"]
    key = os.environ["HMAC_KEY"].encode()
    k8s = K8sClient()
    ex = Exporter(k8s.get, Sender(url, key))
    stopping = {"now": False}
    signal.signal(signal.SIGTERM, lambda *_: stopping.update(now=True))
    log.info("dashboard exporter started")
    while not stopping["now"]:
        ex.tick()
        time.sleep(0.5)
    # Control plane is stopping: one last attempt, then exit within the grace period.
    if ex.sender.queue:
        ex.sender.backoff_until = 0
        ex.sender.flush(time.time())
    log.info("dashboard exporter stopped")


if __name__ == "__main__":
    main()
