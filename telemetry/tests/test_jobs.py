"""DynamoDB job/heartbeat reader: allowlisted reads only, and facts become the right events."""

from __future__ import annotations

import json
from datetime import datetime, timezone
from typing import Any, Dict, List

import pytest

from twin import jobs
from twin.jobs import FORBIDDEN, ProjectionError, guarded_query, heartbeat_events, job_events, read_heartbeat, read_jobs, read_steps
from twin.redact import clean_events, scan

SALT = b"s" * 40
NOW_S = 1_797_000_000.0
NOW_MS = int(NOW_S * 1000)
HOST = "gaming-rig-7"
RAW = "1dd9a256-b452-4f51-8553-4555ed9a4454"
BUCKET_REF = "s3://personal-ai-artifacts-111122223333/outputs/x.json"


def iso(s: float) -> str:
    return datetime.fromtimestamp(s, tz=timezone.utc).isoformat()


class FakeDdb:
    """Low-level DynamoDB client: returns only projected attributes, records every call."""

    def __init__(self) -> None:
        self.items: List[Dict[str, Any]] = []
        self.calls: List[Dict[str, Any]] = []
        self.fail = False

    def put(self, **attrs: Any) -> None:
        item: Dict[str, Any] = {}
        for k, v in attrs.items():
            if isinstance(v, bool):
                item[k] = {"BOOL": v}
            elif isinstance(v, (int, float)):
                item[k] = {"N": str(v)}
            else:
                item[k] = {"S": v}
        self.items.append(item)

    def query(self, **kw: Any) -> Dict[str, Any]:
        self.calls.append(kw)
        if self.fail:
            raise RuntimeError("boom")
        vals = kw["ExpressionAttributeValues"]
        if kw.get("IndexName") == "gsi1":
            rows = [i for i in self.items if i.get("gsi1pk", {}).get("S") == "JOB" and i["gsi1sk"]["S"] >= vals[":s"]["S"]]
        else:
            rows = [i for i in self.items if i["pk"]["S"] == vals[":p"]["S"] and i["sk"]["S"].startswith(vals.get(":s", {}).get("S", ""))]
        names = [kw["ExpressionAttributeNames"].get(t.strip(), t.strip()) for t in kw["ProjectionExpression"].split(",")]
        return {"Items": [{k: v for k, v in r.items() if k in names} for r in rows]}


def poisoned(ddb: FakeDdb, status: str = "running", owner: str = f"home-{HOST}-1a2b3c4d", updated: str = "u1", **extra: Any) -> None:
    """A job record carrying everything the reader must never let out."""
    ddb.put(
        pk=f"JOB#{RAW}", sk="META", gsi1pk="JOB", gsi1sk=f"{iso(NOW_S - 60)}#{RAW}",
        job_id=RAW, job_type="tailor_cv", status=status, current_step="GENERATING",
        lease_owner=owner, lease_expires_at=NOW_S + 100,
        created_at=iso(NOW_S - 60), updated_at=updated, result_ref=BUCKET_REF,
        payload_json=json.dumps({"cv": "Jane Doe, 12 Secret Street"}), result_json='{"response": "private"}',
        error="arn:aws:iam::111122223333:role/x failed", idempotency_key="meowcv-1", submitted_by="meowcv", model="reasoning",
        **extra,
    )


def heartbeat(ddb: FakeDdb, ago: float, accepting: bool = True, node: str = HOST) -> None:
    ddb.put(pk="HEARTBEAT", sk=node, node_id=node, last_seen=NOW_S - ago, accepting_jobs=accepting, version="1.0", capabilities='{"vram_gb": 8}')


# ---- reads -----------------------------------------------------------------------------------


def test_every_query_projects_only_allowlisted_attributes() -> None:
    ddb = FakeDdb()
    heartbeat(ddb, 10)
    poisoned(ddb)
    read_heartbeat(ddb, "t", NOW_S)
    read_jobs(ddb, "t", NOW_S)
    read_steps(ddb, "t", RAW)
    assert len(ddb.calls) == 3
    for call in ddb.calls:
        assert call.get("ProjectionExpression")
        projected = {call["ExpressionAttributeNames"][t.strip()] for t in call["ProjectionExpression"].split(",")}
        assert projected <= jobs.ALLOWED
        assert not projected & FORBIDDEN


def test_guard_refuses_queries_without_or_beyond_the_allowlist() -> None:
    ddb = FakeDdb()
    with pytest.raises(ProjectionError):
        guarded_query(ddb, TableName="t", KeyConditionExpression="pk = :p", ExpressionAttributeValues={":p": {"S": "x"}})
    for bad in ("payload_json", "submitted_by", "error", "sk"):
        with pytest.raises(ProjectionError):
            guarded_query(ddb, TableName="t", KeyConditionExpression="pk = :p", ExpressionAttributeValues={":p": {"S": "x"}},
                          ProjectionExpression="#a", ExpressionAttributeNames={"#a": bad})
    assert ddb.calls == []


def test_heartbeat_reading_counts_fresh_nodes_and_never_names_them() -> None:
    ddb = FakeDdb()
    heartbeat(ddb, 10)
    heartbeat(ddb, 300, node="old-laptop")
    hb = read_heartbeat(ddb, "t", NOW_S)
    assert hb == {"online": True, "accepting": True, "nodes": 1}
    assert HOST not in json.dumps(hb)
    ddb2 = FakeDdb()
    heartbeat(ddb2, 10, accepting=False)
    assert read_heartbeat(ddb2, "t", NOW_S) == {"online": True, "accepting": False, "nodes": 1}
    assert read_heartbeat(FakeDdb(), "t", NOW_S) == {"online": False, "accepting": False, "nodes": 0}
    failing = FakeDdb()
    failing.fail = True
    assert read_heartbeat(failing, "t", NOW_S) is None


def test_job_reading_reduces_owner_and_result_ref() -> None:
    ddb = FakeDdb()
    poisoned(ddb)
    (j,) = read_jobs(ddb, "t", NOW_S)
    assert j["owner"] == "home" and j["hasResult"] is True
    text = json.dumps({k: v for k, v in j.items() if k != "raw"})
    for leak in (HOST, "111122223333", "Jane", "meowcv", "arn:aws"):
        assert leak not in text


def test_an_expired_lease_reads_as_no_owner() -> None:
    ddb = FakeDdb()
    poisoned(ddb)
    ddb.items[0]["lease_expires_at"] = {"N": str(NOW_S - 5)}
    (j,) = read_jobs(ddb, "t", NOW_S)
    assert j["owner"] is None and j["expired"] is True


# ---- events ----------------------------------------------------------------------------------


def steps_from(table: Dict[str, List[Dict[str, Any]]]):
    return lambda raw: table.get(raw, [])


def step(name: str, state: str, at_s: float, attempt: int = 1) -> Dict[str, Any]:
    return {"step": name, "attempt": attempt, "state": state, "at": int(at_s * 1000)}


def job(status: str, owner: Any, updated: str, completed: Any = None) -> Dict[str, Any]:
    return {"raw": RAW, "type": "tailor_cv", "status": status, "step": None, "owner": owner, "expired": False,
            "created": NOW_MS - 60_000, "completed": completed, "updated": updated, "hasResult": status == "completed"}


def test_home_job_becomes_lease_steps_and_a_home_finish() -> None:
    meta: Dict[str, Any] = {}
    st = {RAW: [step("step_triage", "DECIDING", NOW_S - 50), step("step_generation", "GENERATING", NOW_S - 40)]}
    ev1 = job_events(NOW_MS, meta, [job("running", "home", "u1")], steps_from(st), SALT, tower_stopped=True)
    kinds = [e["kind"] for e in ev1]
    assert kinds == ["job.leased", "laya.gate", "job.generate"]
    assert ev1[0]["data"] == {"owner": "home", "queue": "workflow"}
    assert ev1[2]["data"]["at"] == "home"
    st[RAW].append(step("step_verification", "VERIFYING", NOW_S + 20))
    ev2 = job_events(NOW_MS + 60_000, meta, [job("completed", None, "u2", completed=NOW_MS + 30_000)], steps_from(st), SALT, tower_stopped=True)
    assert [e["kind"] for e in ev2] == ["laya.verify", "s3.result", "job.finished"]
    assert ev2[-1]["data"] == {"outcome": "completed", "executedBy": "home"}
    # Same pseudonym throughout, never the raw id.
    assert len({e["jobId"] for e in ev1 + ev2}) == 1 and RAW not in json.dumps(ev1 + ev2)


def test_unchanged_record_emits_nothing_and_steps_are_not_reread() -> None:
    meta: Dict[str, Any] = {}
    calls: List[str] = []

    def steps(raw: str):
        calls.append(raw)
        return []

    job_events(NOW_MS, meta, [job("running", "home", "u1")], steps, SALT, True)
    assert job_events(NOW_MS + 60_000, meta, [job("running", "home", "u1")], steps, SALT, True) == []
    assert len(calls) == 1


def test_home_forward_and_cloud_takeover() -> None:
    meta: Dict[str, Any] = {}
    st = {RAW: [step("step_triage", "DECIDING", NOW_S - 50), step("step_gpu_dispatch", "WAITING_GPU", NOW_S - 45)]}
    ev = job_events(NOW_MS, meta, [job("queued", "home", "u1")], steps_from(st), SALT, True)
    assert "job.forwarded" in [e["kind"] for e in ev]
    ev2 = job_events(NOW_MS + 60_000, meta, [job("running", "cloud", "u2")], steps_from(st), SALT, False)
    assert ev2[0]["data"] == {"owner": "cloud", "queue": "gpu"}
    ev3 = job_events(NOW_MS + 120_000, meta, [job("completed", None, "u3", completed=NOW_MS + 100_000)], steps_from(st), SALT, False)
    assert ev3[-1]["data"]["executedBy"] == "cloud"


def test_cloud_dispatch_is_an_enqueue_not_a_forward() -> None:
    meta: Dict[str, Any] = {}
    st = {RAW: [step("step_gpu_dispatch", "WAITING_GPU", NOW_S - 45)]}
    ev = job_events(NOW_MS, meta, [job("queued", "cloud", "u1")], steps_from(st), SALT, False)
    assert [e["kind"] for e in ev] == ["job.leased", "job.enqueued"]


def test_retry_back_to_queued_and_final_failure() -> None:
    meta: Dict[str, Any] = {}
    st = {RAW: [step("step_generation", "GENERATING", NOW_S - 40, 1)]}
    job_events(NOW_MS, meta, [job("running", "home", "u1")], steps_from(st), SALT, True)
    ev = job_events(NOW_MS + 60_000, meta, [job("queued", None, "u2")], steps_from(st), SALT, True)
    kinds = [e["kind"] for e in ev]
    assert "job.failed" in kinds and "job.leased" in kinds  # lease released mid-job, then the retry
    failed = next(e for e in ev if e["kind"] == "job.failed")
    assert failed["data"] == {"queue": "workflow", "receiveCount": 1} and failed["confidence"] == "inferred"
    ev2 = job_events(NOW_MS + 120_000, meta, [job("failed", None, "u3", completed=NOW_MS + 110_000)], steps_from(st), SALT, True)
    assert [e["kind"] for e in ev2] == ["job.dlq"]


def test_executor_is_inferred_from_the_tower_when_no_lease_was_seen() -> None:
    ev = job_events(NOW_MS, {}, [job("completed", None, "u1", completed=NOW_MS)], steps_from({}), SALT, tower_stopped=True)
    fin = ev[-1]
    assert fin["data"]["executedBy"] == "home" and fin["confidence"] == "inferred"


def test_heartbeat_events_only_on_change() -> None:
    meta: Dict[str, Any] = {}
    hb = {"online": True, "accepting": True, "nodes": 1}
    assert [e["kind"] for e in heartbeat_events(NOW_MS, meta, hb)] == ["home.heartbeat"]
    assert heartbeat_events(NOW_MS + 60_000, meta, dict(hb)) == []
    assert heartbeat_events(NOW_MS + 120_000, meta, None) == []
    assert heartbeat_events(NOW_MS + 180_000, meta, {**hb, "accepting": False})[0]["data"]["accepting"] is False


def test_everything_the_reader_produces_is_public_safe() -> None:
    ddb = FakeDdb()
    heartbeat(ddb, 5)
    poisoned(ddb)
    ddb.put(pk=f"JOB#{RAW}", sk="STEP#step_gpu_dispatch#001", step_id="step_gpu_dispatch", attempt=1, state="WAITING_GPU",
            completed_at=iso(NOW_S - 10), output_json=json.dumps({"forwarded_by": f"home:{HOST}", "reason": "laya"}))
    meta: Dict[str, Any] = {}
    evs = heartbeat_events(NOW_MS, meta, read_heartbeat(ddb, "t", NOW_S))
    evs += job_events(NOW_MS, meta, read_jobs(ddb, "t", NOW_S) or [], lambda raw: read_steps(ddb, "t", raw), SALT, True)
    cleaned = clean_events(evs)
    assert len(cleaned) == len(evs)
    assert scan(cleaned) == []
    for leak in (HOST, "111122223333", RAW, "Jane", "meowcv", "personal-ai"):
        assert leak not in json.dumps(cleaned)
    # The reader's memory (kept in the dashboard's own table) holds pseudonyms, never raw ids or hosts.
    assert RAW not in json.dumps(meta) and HOST not in json.dumps(meta)


# ---- end to end through the poll ---------------------------------------------------------------


class FakeSsm:
    def __init__(self, values: Dict[str, str]) -> None:
        self.values = values

    def get_parameter(self, Name: str, WithDecryption: bool = False) -> Dict[str, Any]:
        return {"Parameter": {"Value": self.values[Name]}}


def test_poll_publishes_home_events_and_blocks_the_pc_name() -> None:
    from tests.test_telemetry import World
    from twin import handlers

    handlers._params.clear()
    w = World()
    ddb = FakeDdb()
    heartbeat(ddb, 5)
    poisoned(ddb)
    w.env.jobs_table, w.env.job_salt_param, w.env.deny_words_param = "jobs", "/salt", "/deny"
    w.clients._c["dynamodb"] = ddb
    w.clients._c["ssm"] = FakeSsm({"/salt": "x" * 40, "/deny": HOST})
    # The poll runs at the fake table's time, so the heartbeat is fresh.
    w.sqs.depth[list(w.env.queue_urls.values())[0]] = (0, 1)
    w.poll(NOW_MS)
    live = w.s3.objects["live.json"]
    kinds = [e["kind"] for e in live["events"]]
    assert "home.heartbeat" in kinds and "job.leased" in kinds
    w.assert_safe()
    text = json.dumps(live)
    for leak in (HOST, RAW, "111122223333", "meowcv", "Jane"):
        assert leak not in text


def test_poll_without_salt_publishes_heartbeat_but_no_jobs() -> None:
    from tests.test_telemetry import World
    from twin import handlers

    handlers._params.clear()
    w = World()
    ddb = FakeDdb()
    heartbeat(ddb, 5)
    poisoned(ddb)
    w.env.jobs_table, w.env.job_salt_param = "jobs", "/salt"
    w.clients._c["dynamodb"] = ddb
    w.clients._c["ssm"] = FakeSsm({"/salt": "unset"})
    w.sqs.depth[list(w.env.queue_urls.values())[0]] = (1, 0)
    w.poll(NOW_MS)
    kinds = [e["kind"] for e in w.s3.objects["live.json"]["events"]]
    assert "job.leased" not in kinds


def home_world(monkeypatch: Any) -> Any:
    """A World whose home PC heartbeat reading is set directly: w.hb."""
    from tests.test_telemetry import World
    from twin import handlers

    handlers._params.clear()
    w = World()
    w.env.jobs_table = "jobs"
    w.clients._c["dynamodb"] = FakeDdb()
    w.hb = {"online": True, "accepting": True, "nodes": 1}
    monkeypatch.setattr(jobs, "read_heartbeat", lambda *_: dict(w.hb))
    return w


def beats(doc: Dict[str, Any]) -> List[Dict[str, Any]]:
    return [e for e in doc["events"] if e["kind"] == "home.heartbeat"]


def test_a_run_that_starts_while_the_pc_stays_online_knows_it_is_online(monkeypatch: Any) -> None:
    from tests.test_telemetry import Q
    from twin.runs import QUIET_CLOSE_MS

    w = home_world(monkeypatch)
    day = 24 * 60 * 60_000
    w.poll(NOW_MS)  # online; no run is open
    live = w.s3.objects["live.json"]
    assert live["run"] is None and beats(live)[0]["data"]["online"] is True
    start = NOW_MS + 3 * day  # nothing changed for days, then a job arrives
    w.sqs.depth[Q["workflow"]] = (0, 1)
    w.poll(start)
    live = w.s3.objects["live.json"]
    assert [(e["ts"], e["data"]["online"]) for e in beats(live)] == [(start, True)]
    # The recorded run carries it too, so a replay draws the PC as online.
    w.sqs.depth[Q["workflow"]] = (0, 0)
    w.poll(start + 60_000)
    w.poll(start + 60_000 + QUIET_CLOSE_MS)
    run = w.s3.objects["live.json"]["run"]
    assert run["open"] is False
    assert len(beats(w.s3.objects[f"runs/{run['id']}.json"])) == 1
    # Going offline long after the run closed still reaches Live.
    w.hb = {"online": False, "accepting": False, "nodes": 0}
    w.poll(start + day)
    assert beats(w.s3.objects["live.json"])[-1]["data"]["online"] is False
    w.assert_safe()


def test_a_heartbeat_change_does_not_keep_a_run_open(monkeypatch: Any) -> None:
    from tests.test_telemetry import Q
    from twin.runs import QUIET_CLOSE_MS

    w = home_world(monkeypatch)
    w.poll(NOW_MS - 60_000)  # asleep baseline
    w.sqs.depth[Q["workflow"]] = (0, 1)
    w.poll(NOW_MS)
    w.sqs.depth[Q["workflow"]] = (0, 0)
    done = NOW_MS + 60_000
    w.poll(done)
    w.hb = {"online": False, "accepting": False, "nodes": 0}
    w.poll(done + QUIET_CLOSE_MS - 60_000)
    w.poll(done + QUIET_CLOSE_MS)
    run = w.s3.objects["live.json"]["run"]
    assert run["open"] is False and run["end"] == done


def test_a_run_left_open_by_the_old_code_closes_on_the_first_poll(monkeypatch: Any) -> None:
    """Live on 2026-12-23: a home-only run open for ten days, with no "last" recorded."""
    w = home_world(monkeypatch)
    old = NOW_MS - 10 * 24 * 60 * 60_000
    meta = w.store.get_meta()
    meta["openRun"] = {"id": "r-20261213-190907", "start": old}
    meta["poll"] = {"queues": {q: {"visible": 0, "inFlight": 0} for q in ("workflow", "gpu", "workflowDlq", "gpuDlq")}}
    w.store.put_meta(meta)
    out = w.poll(NOW_MS)
    assert out["closed"] == ["r-20261213-190907"]
    live = w.s3.objects["live.json"]
    assert live["run"]["open"] is False and beats(live)[-1]["data"]["online"] is True
    assert [r["id"] for r in w.s3.objects["runs/index.json"]["runs"]] == ["r-20261213-190907"]
