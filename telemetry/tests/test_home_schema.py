"""Home-primary platform: event vocabulary parity and the new public-safety rules."""

from __future__ import annotations

import re
from pathlib import Path

import pytest

from twin.events import SCHEMA
from twin.redact import RedactionError, assert_public_safe, clean_event, scan, set_deny_words

EVENTS_TS = Path(__file__).resolve().parents[2] / "web" / "src" / "model" / "events.ts"


def ts_kinds() -> set[str]:
    src = EVENTS_TS.read_text(encoding="utf-8")
    body = src[src.index("export const EVENT_KINDS = [") : src.index("] as const;")]
    return set(re.findall(r'^\s*"([a-z0-9]+\.[a-z_]+)",', body, re.M))


def test_client_and_server_list_the_same_kinds() -> None:
    assert ts_kinds() == set(SCHEMA)


def ev(kind: str, data: dict, job: str | None = None) -> dict:
    out = {"id": "eabc", "ts": 1, "kind": kind, "confidence": "observed", "data": data}
    if job:
        out["jobId"] = job
    return out


def test_heartbeat_keeps_booleans_and_a_bounded_count_only() -> None:
    raw = {"online": True, "accepting": False, "nodes": 2, "node_id": "gaming-pc", "nodes_list": ["gaming-pc"], "last_seen": 1765350000}
    assert clean_event(ev("home.heartbeat", raw))["data"] == {"online": True, "accepting": False, "nodes": 2}
    assert clean_event(ev("home.heartbeat", {"nodes": 999}))["data"] == {}
    assert clean_event(ev("home.heartbeat", {"nodes": 1.5}))["data"] == {}
    assert clean_event(ev("home.heartbeat", {"nodes": True}))["data"] == {}


def test_lease_owner_must_be_reduced_to_home_or_cloud() -> None:
    assert clean_event(ev("job.leased", {"owner": "home", "queue": "workflow"}))["data"] == {"owner": "home", "queue": "workflow"}
    raw_owner = "home-gaming-pc-1a2b3c4d"
    assert clean_event(ev("job.leased", {"owner": raw_owner, "queue": "workflow", "lease_expires_at": 1}))["data"] == {"queue": "workflow"}


def test_new_fields_accept_only_their_fixed_values() -> None:
    assert clean_event(ev("job.forwarded", {"reason": "laya", "forwarded_by": "home:gaming-pc"}))["data"] == {"reason": "laya"}
    assert clean_event(ev("job.forwarded", {"reason": "it was long"}))["data"] == {}
    assert clean_event(ev("alarm.state", {"queue": "gpu", "state": "ALARM", "alarmName": "x-gpu-queue-age-wake"}))["data"] == {"queue": "gpu", "state": "ALARM"}
    assert clean_event(ev("lambda.invoked", {"action": "skip_wake"}))["data"] == {"action": "skip_wake"}
    assert clean_event(ev("lambda.invoked", {"action": "alarm_wake"}))["data"] == {"action": "alarm_wake"}
    assert clean_event(ev("job.finished", {"outcome": "completed", "executedBy": "home"}))["data"] == {"outcome": "completed", "executedBy": "home"}
    assert clean_event(ev("job.finished", {"outcome": "completed", "executedBy": "home:gaming-pc"}))["data"] == {"outcome": "completed"}
    assert clean_event(ev("laya.gate", {"result": "pass", "at": "home"}))["data"] == {"result": "pass", "at": "home"}
    assert clean_event(ev("ingress.read", {"route": "result", "count": 3, "job_id": "abc"}))["data"] == {"route": "result", "count": 3}


@pytest.mark.parametrize(
    "bad",
    [
        "home-gaming-pc-1a2b3c4d",  # home lease owner
        "cloud-ip-10-0-1-5-0a1b2c3d-gpu",  # cloud GPU lease owner
        "home:gaming-pc",  # executed_by in a result
        "personal-ai-home-worker",  # IAM user of the home worker
        "personal-ai-jobs",  # DynamoDB jobs table
        "JOB#abc",
        "STEP#step_generation#001",
        "IDEMP#meowcv-1",
        "HEARTBEAT",
        "OUTBOX",
    ],
)
def test_scanner_blocks_home_and_table_identifiers(bad: str) -> None:
    with pytest.raises(RedactionError):
        assert_public_safe({"note": bad})


def test_scanner_allows_what_the_dashboard_publishes() -> None:
    ok = [
        ev("home.heartbeat", {"online": True, "accepting": True, "nodes": 1}),
        ev("job.leased", {"owner": "home", "queue": "workflow"}, "jabcdefghij"),
        ev("job.leased", {"owner": "cloud", "queue": "gpu"}, "jabcdefghij"),
        ev("job.finished", {"outcome": "completed", "executedBy": "home"}, "jabcdefghij"),
        ev("lambda.invoked", {"action": "skip_wake"}),
        ev("alarm.state", {"queue": "workflow", "state": "INSUFFICIENT_DATA"}),
        {"byExecutor": {"home": 3, "cloud": 1}, "run": "r-20261211-065500"},
    ]
    assert scan(ok) == []


def test_deny_words_block_the_home_pc_name_set_at_run_time() -> None:
    try:
        set_deny_words(["Gaming-PC", "ab", ""])  # too-short words are ignored
        with pytest.raises(RedactionError):
            assert_public_safe({"note": "seen on gaming-pc today"})
        assert scan({"note": "about"}) == []  # "ab" was ignored, so this is not blocked
        assert scan({"note": "gaming-pcs"}) == []  # whole words only
    finally:
        set_deny_words([])
    assert scan({"note": "gaming-pc"}) == []
