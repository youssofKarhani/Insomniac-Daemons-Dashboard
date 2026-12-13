"""Exporter tests: Kubernetes diffing, sending, and the full path exporter -> ingest ->
telemetry using the dashboard's real code. (Job steps now come from DynamoDB via the
telemetry Lambda; see telemetry/tests/test_jobs.py.)"""

from __future__ import annotations

import json
from typing import Any, Dict, List, Tuple

import exporter as ex
from twin import ingest
from twin.handlers import handle as telemetry_handle

from test_telemetry import T0, World

KEY, SALT = "k" * 40, "s" * 40


class Capture:
    def __init__(self, code: int = 202) -> None:
        self.code = code
        self.bodies: List[Tuple[bytes, Dict[str, str]]] = []

    def __call__(self, url: str, body: bytes, headers: Dict[str, str]) -> int:
        self.bodies.append((body, headers))
        return self.code


def test_job_store_path_is_gone() -> None:
    src = open(ex.__file__, encoding="utf-8").read()
    assert "import sqlite3" not in src and "jobs.db" not in src and not hasattr(ex, "JobStore")


# ---- Kubernetes ------------------------------------------------------------------------


def fake_k8s(state: Dict[str, Any]):
    def get(path: str, **params: str) -> Dict[str, Any]:
        if state.get("fail") == path:
            raise OSError("api down")
        if path.endswith("/personal-ai-infra/deployments"):
            return {"items": [{"metadata": {"name": n}, "spec": {"replicas": 1}, "status": {"readyReplicas": 1 if state["pods"] else 0}}
                              for n in ex.PLATFORM_DEPLOYMENTS]}
        if path.endswith("/deployments/vllm-inference"):
            return {"spec": {"replicas": state["replicas"]}}
        if path.endswith("/personal-ai-inference/pods"):
            phase = state["vllm"]
            if phase == "absent":
                return {"items": []}
            ready = "True" if phase == "ready" else "False"
            return {"items": [{"metadata": {"name": "vllm-inference-1", "creationTimestamp": "2026-11-17T10:00:00Z"},
                               "status": {"phase": "Pending" if phase == "pending" else "Running", "conditions": [{"type": "Ready", "status": ready}]}}]}
        if path == "/api/v1/nodes":
            return {"items": [{"status": {"conditions": [{"type": "Ready", "status": "True"}]}}] if state["node"] else []}
        if path.endswith("/personal-ai-inference/events"):
            return {"items": [{"metadata": {"uid": "u1"}, "count": 1, "source": {"component": "cluster-autoscaler"},
                               "lastTimestamp": "2026-11-17T10:00:05Z", "involvedObject": {"kind": "Pod"}}] if state["scaleup"] else []}
        if path == "/api/v1/events":
            return {"items": [{"metadata": {"uid": "u2"}, "count": 1, "source": {"component": "cluster-autoscaler"},
                               "lastTimestamp": "2026-11-17T10:09:00Z", "involvedObject": {"kind": "Node"}},
                              {"metadata": {"uid": "u3"}, "count": 1, "source": {"component": "kubelet"},
                               "lastTimestamp": "2026-11-17T10:09:00Z", "involvedObject": {"kind": "Node"}}] if state["scaledown"] else []}
        raise AssertionError(path)

    return get


def test_kubernetes_changes_become_events_once() -> None:
    st = {"pods": False, "replicas": 0, "vllm": "absent", "node": False, "scaleup": False, "scaledown": False}
    cap = Capture()
    e = ex.Exporter(fake_k8s(st), ex.Sender("u", KEY.encode(), post=cap), now=lambda: T0 / 1000)
    kinds = lambda: [(x["kind"], x["data"]) for x in e.sender.queue]  # noqa: E731
    e.poll_k8s()
    assert kinds() == [("pods.ready", {"ready": False}), ("keda.scale", {"replicas": 0}), ("vllm.state", {"state": "absent"}), ("node.joined", {"joined": False})]
    e.sender.queue.clear()
    e.poll_k8s()
    assert kinds() == []  # nothing changed
    st.update(pods=True, replicas=1, vllm="pending", scaleup=True)
    e.poll_k8s()
    st.update(vllm="loading", node=True)
    e.poll_k8s()
    st.update(vllm="ready")
    e.poll_k8s()
    st.update(replicas=0, vllm="absent", node=False, scaledown=True)
    e.poll_k8s()
    e.poll_k8s()  # same autoscaler events again: not repeated
    assert kinds() == [
        ("pods.ready", {"ready": True}), ("keda.scale", {"replicas": 1}), ("vllm.state", {"state": "pending"}),
        ("asg.desired", {"desired": 1, "by": "cluster-autoscaler"}),
        ("vllm.state", {"state": "loading"}), ("node.joined", {"joined": True}),
        ("vllm.state", {"state": "ready"}),
        ("keda.scale", {"replicas": 0}), ("vllm.state", {"state": "absent"}), ("node.joined", {"joined": False}),
        ("asg.desired", {"desired": 0, "by": "cluster-autoscaler"}),
    ]


def test_failed_kubernetes_read_is_unknown_not_a_change() -> None:
    st = {"pods": True, "replicas": 1, "vllm": "ready", "node": True, "scaleup": False, "scaledown": False}
    e = ex.Exporter(fake_k8s(st), ex.Sender("u", KEY.encode(), post=Capture()), now=lambda: T0 / 1000)
    e.poll_k8s()
    e.sender.queue.clear()
    st["fail"] = "/api/v1/nodes"
    e.poll_k8s()
    assert e.sender.queue == []
    st.pop("fail")
    e.poll_k8s()
    assert e.sender.queue == []  # still joined: no flip-flop after the outage


# ---- sending ---------------------------------------------------------------------------


def test_signature_is_accepted_by_the_real_ingest_verifier() -> None:
    body = b'{"v":1,"events":[]}'
    assert ingest.verify(KEY.encode(), ex.sign(KEY.encode(), body, T0), body, T0)


def test_failed_send_keeps_events_and_backs_off() -> None:
    cap = Capture(code=500)
    s = ex.Sender("u", KEY.encode(), post=cap)
    s.add([ex.ev("pods.ready", T0, "k", {"ready": True})])
    assert s.due(100.0)
    assert s.flush(100.0) is False and len(s.queue) == 1
    assert not s.due(101.0) and s.due(102.0)
    s.flush(102.0)
    assert s.backoff == 8.0
    cap.code = 202
    assert s.flush(200.0) and s.queue == [] and s.backoff == 2.0


def test_heartbeat_is_sent_when_idle() -> None:
    cap = Capture()
    s = ex.Sender("u", KEY.encode(), post=cap)
    s.last_sent = 100.0
    assert not s.due(150.0) and s.due(160.0)
    s.flush(160.0)
    assert json.loads(cap.bodies[0][0]) == {"v": 1, "events": []}


def test_queue_is_capped() -> None:
    s = ex.Sender("u", KEY.encode(), post=Capture())
    s.add([ex.ev("pods.ready", T0 + i, f"k{i}", {"ready": True}) for i in range(ex.MAX_QUEUE + 10)])
    assert len(s.queue) == ex.MAX_QUEUE and s.queue[0]["key"] == "k10"


# ---- end to end: exporter -> ingest -> telemetry -> public files ---------------------


def test_full_path_into_the_dashboard() -> None:
    st = {"pods": True, "replicas": 1, "vllm": "ready", "node": True, "scaleup": False, "scaledown": False}
    cap = Capture()
    e = ex.Exporter(fake_k8s(st), ex.Sender("https://ingest.invalid", KEY.encode(), post=cap), now=lambda: T0 / 1000 + 60)
    e.poll_k8s()
    while e.sender.queue:
        assert e.sender.flush(T0 / 1000 + 60)
    sec = ingest.Secrets(lambda n: {"h": KEY, "s": SALT}[n], "h", "s")
    forwarded: List[Dict[str, Any]] = []
    now = T0 + 120_000
    for body, _ in cap.bodies:
        url_event = {"requestContext": {"http": {"method": "POST"}}, "headers": {k.lower(): v for k, v in ex.sign(KEY.encode(), body, now).items()},
                     "body": body.decode(), "isBase64Encoded": False}
        assert ingest.handle(url_event, sec, forwarded.append, now_ms=now)["statusCode"] == 202
    w = World()
    w.ec2.cp_state = "running"
    w.poll(T0)
    for msg in forwarded:
        telemetry_handle(json.loads(json.dumps(msg)), w.env, w.clients, w.store, now_ms=now)
    live = w.s3.objects["live.json"]
    kinds = [x["kind"] for x in live["events"]]
    assert "vllm.state" in kinds and "pods.ready" in kinds
    assert live["exporterAt"] == now
    w.assert_safe()
