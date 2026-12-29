"""Reads the platform's DynamoDB jobs table in the 1-minute poll (home-primary platform).

Two readings:
  * the home PC's heartbeat: online, accepting and a node count; never node names;
  * recent jobs and their steps: status, step, lease owner (reduced to home | cloud) and
    whether a result exists. Never payloads, results, errors, idempotency keys, the app
    that submitted the job, or step outputs.

Every Query names its attributes in a ProjectionExpression drawn from fixed allowlists
(QueryGuard enforces it). Raw values that would identify something (lease owner ids name a
host; result refs name the bucket, and so the account) are reduced inside this module.
Job ids are pseudonymised with the same salted HMAC as the ingest Lambda.

Pure apart from the `ddb` client passed in; tests use a fake.
"""

from __future__ import annotations

import logging
from datetime import datetime, timezone
from typing import Any, Dict, Iterable, List, Optional, Tuple

from .events import make
from .ingest import pseudonym, source_key

log = logging.getLogger()

HEARTBEAT_STALE_S = 90  # services/wake_lambda/jobs_api.py HOME_NODE_STALE_SECONDS
WINDOW_S = 2 * 60 * 60  # recent jobs read each poll
MAX_JOBS = 50
FORGET_MS = 3 * 60 * 60 * 1000  # per-job memory kept this long after the last change

# Attribute allowlists, per kind of read. Nothing outside these is ever projected.
HEARTBEAT_ATTRS = ("last_seen", "accepting_jobs")
META_ATTRS = (
    "job_id",
    "job_type",
    "status",
    "current_step",
    "lease_owner",
    "lease_expires_at",
    "created_at",
    "started_at",
    "completed_at",
    "updated_at",
    "result_ref",
)
STEP_ATTRS = ("step_id", "attempt", "state", "started_at", "completed_at")
ALLOWED = frozenset(HEARTBEAT_ATTRS + META_ATTRS + STEP_ATTRS)
# Never read, whatever the Query: listed so tests can check none slips into a projection.
FORBIDDEN = frozenset(
    {
        "payload_json",
        "payload_ref",
        "result_json",
        "error",
        "output_json",
        "idempotency_key",
        "submitted_by",
        "model",
        "capabilities",
        "version",
        "node_id",
        "sk",
    }
)

TERMINAL = {"completed", "needs_review", "rejected", "failed", "cancelled"}
JOB_TYPES = {
    "tailor_cv",
    "tailor_cover_letter",
    "job_analysis",
    "application_reasoning",
    "news_summarization",
    "decision_classification",
    "general_inference",
    "hybrid_verified_task",
}


class ProjectionError(ValueError):
    pass


def projection(attrs: Iterable[str]) -> Tuple[str, Dict[str, str]]:
    """ProjectionExpression with every name aliased (some, like `status`, are reserved words)."""
    names: Dict[str, str] = {}
    parts = []
    for i, a in enumerate(attrs):
        if a not in ALLOWED or a in FORBIDDEN:
            raise ProjectionError(f"attribute not allowed: {a}")
        alias = f"#a{i}"
        names[alias] = a
        parts.append(alias)
    return ", ".join(parts), names


def guarded_query(ddb: Any, **kwargs: Any) -> List[Dict[str, Any]]:
    """Query with a mandatory, allowlisted projection; follows pagination (bounded by Limit)."""
    proj = kwargs.get("ProjectionExpression")
    names = kwargs.get("ExpressionAttributeNames") or {}
    if not proj:
        raise ProjectionError("every Query needs a ProjectionExpression")
    for token in (t.strip() for t in proj.split(",")):
        real = names.get(token, token)
        if real not in ALLOWED or real in FORBIDDEN:
            raise ProjectionError(f"attribute not allowed: {real}")
    items: List[Dict[str, Any]] = []
    limit = kwargs.get("Limit")
    while True:
        resp = ddb.query(**kwargs)
        items.extend(resp.get("Items", []))
        if "LastEvaluatedKey" not in resp or (limit and len(items) >= limit):
            return items[:limit] if limit else items
        kwargs["ExclusiveStartKey"] = resp["LastEvaluatedKey"]


# ---- attribute helpers (low-level DynamoDB JSON) -----------------------------------------


def _s(item: Dict[str, Any], name: str) -> Optional[str]:
    v = item.get(name)
    return v.get("S") if isinstance(v, dict) else None


def _n(item: Dict[str, Any], name: str) -> Optional[float]:
    v = item.get(name)
    try:
        return float(v["N"]) if isinstance(v, dict) and "N" in v else None
    except (TypeError, ValueError):
        return None


def _b(item: Dict[str, Any], name: str) -> Optional[bool]:
    v = item.get(name)
    return v.get("BOOL") if isinstance(v, dict) and isinstance(v.get("BOOL"), bool) else None


def iso_ms(value: Optional[str]) -> Optional[int]:
    if not value:
        return None
    try:
        return int(datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp() * 1000)
    except ValueError:
        return None


def owner_kind(raw: Optional[str]) -> Optional[str]:
    """home-<host>-<hex> -> "home", cloud-... -> "cloud". The raw id is never kept."""
    if not raw:
        return None
    if raw.startswith("home-"):
        return "home"
    if raw.startswith("cloud-"):
        return "cloud"
    return None


# ---- readings ------------------------------------------------------------------------------


def read_heartbeat(ddb: Any, table: str, now_s: float) -> Optional[Dict[str, Any]]:
    """{"online", "accepting", "nodes"} or None if the read failed. No names are read."""
    proj, names = projection(HEARTBEAT_ATTRS)
    try:
        items = guarded_query(
            ddb,
            TableName=table,
            KeyConditionExpression="pk = :p",
            ExpressionAttributeValues={":p": {"S": "HEARTBEAT"}},
            ProjectionExpression=proj,
            ExpressionAttributeNames=names,
        )
    except ProjectionError:
        raise
    except Exception as exc:  # noqa: BLE001
        log.warning("heartbeat read failed: %s", type(exc).__name__)
        return None
    fresh = [i for i in items if (_n(i, "last_seen") or 0) > now_s - HEARTBEAT_STALE_S]
    return {
        "online": bool(fresh),
        "accepting": any(_b(i, "accepting_jobs") is not False for i in fresh),
        "nodes": min(len(fresh), 20),
    }


def read_jobs(ddb: Any, table: str, now_s: float) -> Optional[List[Dict[str, Any]]]:
    """Recent job records, reduced. `raw` is the platform job id: used for the step read and
    for the pseudonym only, never published."""
    proj, names = projection(META_ATTRS)
    # gsi1sk is "<created_at ISO-8601 UTC>#<job_id>", so a string bound on the time works.
    since = datetime.fromtimestamp(now_s - WINDOW_S, tz=timezone.utc).isoformat()
    try:
        items = guarded_query(
            ddb,
            TableName=table,
            IndexName="gsi1",
            KeyConditionExpression="gsi1pk = :p AND gsi1sk >= :s",
            ExpressionAttributeValues={":p": {"S": "JOB"}, ":s": {"S": since}},
            ProjectionExpression=proj,
            ExpressionAttributeNames=names,
            ScanIndexForward=False,
            Limit=MAX_JOBS,
        )
    except ProjectionError:
        raise
    except Exception as exc:  # noqa: BLE001
        log.warning("job read failed: %s", type(exc).__name__)
        return None
    out = []
    for i in items:
        raw = _s(i, "job_id")
        if not raw:
            continue
        expires = _n(i, "lease_expires_at")
        owner = owner_kind(_s(i, "lease_owner"))
        out.append(
            {
                "raw": raw,
                "type": _s(i, "job_type") if _s(i, "job_type") in JOB_TYPES else None,
                "status": (_s(i, "status") or "").lower(),
                "step": _s(i, "current_step"),
                "owner": owner if owner and (expires is None or expires >= now_s) else None,
                "expired": bool(owner) and expires is not None and expires < now_s,
                "created": iso_ms(_s(i, "created_at")),
                "completed": iso_ms(_s(i, "completed_at")),
                "updated": _s(i, "updated_at") or "",
                "hasResult": bool(_s(i, "result_ref")),
            }
        )
    return out


def read_steps(ddb: Any, table: str, raw_id: str) -> List[Dict[str, Any]]:
    proj, names = projection(STEP_ATTRS)
    try:
        items = guarded_query(
            ddb,
            TableName=table,
            KeyConditionExpression="pk = :p AND begins_with(sk, :s)",
            ExpressionAttributeValues={":p": {"S": f"JOB#{raw_id}"}, ":s": {"S": "STEP#"}},
            ProjectionExpression=proj,
            ExpressionAttributeNames=names,
        )
    except ProjectionError:
        raise
    except Exception as exc:  # noqa: BLE001
        log.warning("step read failed: %s", type(exc).__name__)
        return []
    out = []
    for i in items:
        step = _s(i, "step_id")
        if not step or not step.startswith("step_"):
            continue
        out.append(
            {
                "step": step,
                "attempt": int(_n(i, "attempt") or 1),
                "state": (_s(i, "state") or "").upper(),
                "at": iso_ms(_s(i, "completed_at")) or iso_ms(_s(i, "started_at")),
            }
        )
    return sorted(out, key=lambda s: (s["at"] or 0, s["step"], s["attempt"]))


# ---- facts to dashboard events ----------------------------------------------------------------


def heartbeat_events(now_ms: int, meta: Dict[str, Any], hb: Optional[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """home.heartbeat when online, accepting or the node count changed."""
    if hb is None:
        return []
    prev = meta.get("home")
    meta["home"] = hb
    if prev == hb:
        return []
    meta["homeSince"] = now_ms
    return [make("home.heartbeat", now_ms, f"poll-hb|{now_ms}", hb)]


def standing_heartbeat(meta: Dict[str, Any], ts_ms: int) -> Optional[Dict[str, Any]]:
    """The reading still in force, as an event at `ts_ms`. None before the first reading.

    Heartbeats are emitted only when they change, so a run that starts while the PC has been
    online for days contains none. This puts the known state at its start.
    """
    hb = meta.get("home")
    return make("home.heartbeat", ts_ms, f"standing-hb|{ts_ms}", hb) if hb else None


def job_events(
    now_ms: int,
    meta: Dict[str, Any],
    jobs: List[Dict[str, Any]],
    steps_of: Any,
    salt: bytes,
    tower_stopped: bool,
) -> List[Dict[str, Any]]:
    """Diffs fresh job readings against meta["jobs"] (keyed by pseudonym) and returns events.

    `steps_of(raw_id)` reads a job's steps; it is called only for jobs whose record changed.
    """
    known: Dict[str, Dict[str, Any]] = meta.setdefault("jobs", {})
    out: List[Dict[str, Any]] = []

    def src(raw: str, *parts: Any) -> str:
        return source_key(salt, "j|" + raw + "|" + "|".join(str(p) for p in parts))

    for j in jobs:
        raw = j["raw"]
        jid = pseudonym(salt, raw)
        k = known.get(jid) or {"status": None, "owner": None, "seen": [], "home": False, "cloud": False, "dispatch": False, "decision": False, "updated": "", "attempt": 0}
        changed = j["updated"] != k["updated"] or j["owner"] != k["owner"] or j["status"] != k["status"]
        if not changed:
            k["last"] = now_ms
            known[jid] = k
            continue

        def at_now() -> str:
            if j["owner"]:
                return j["owner"]
            if k["home"] and not k["cloud"]:
                return "home"
            if k["cloud"]:
                return "cloud"
            return "home" if tower_stopped else "cloud"

        # Lease taken, changed hands, released or expired.
        if j["owner"] and j["owner"] != k["owner"]:
            k[j["owner"]] = True
            out.append(make("job.leased", now_ms, src(raw, "lease", j["owner"], now_ms), {"owner": j["owner"], "queue": "gpu" if k["dispatch"] and j["owner"] == "cloud" else "workflow"}, job_id=jid))
        elif not j["owner"] and k["owner"] and j["status"] not in TERMINAL:
            out.append(make("job.leased", now_ms, src(raw, "lease", "none", now_ms), {"owner": "none", "queue": "gpu" if k["dispatch"] else "workflow"}, confidence="inferred", job_id=jid))

        # New step records, in source-time order.
        seen = set(k["seen"])
        for st in steps_of(raw):
            key = f'{st["step"]}#{st["attempt"]}#{st["state"]}'
            if key in seen:
                continue
            seen.add(key)
            ts = st["at"] or now_ms
            att = st["attempt"]
            k["attempt"] = max(k["attempt"], att)
            where = at_now()
            name, state = st["step"], st["state"]
            if name == "step_triage":
                out.append(make("laya.gate", ts, src(raw, key), {"result": "reject" if state == "REJECTED" else "pass", "at": where}, confidence="inferred" if not j["owner"] else "observed", job_id=jid))
            elif name == "step_decision" and state == "DECIDING":
                k["decision"] = True
                out.append(make("laya.gate", ts, src(raw, key), {"result": "decision", "at": where}, job_id=jid))
            elif name == "step_gpu_dispatch":
                k["dispatch"] = True
                if where == "home":
                    out.append(make("job.forwarded", ts, src(raw, key), {}, job_id=jid))
                else:
                    out.append(make("job.enqueued", ts, src(raw, key), {"queue": "gpu"}, job_id=jid))
            elif name == "step_generation":
                out.append(make("job.generate", ts, src(raw, key), {"attempt": att, "at": "cloud" if k["dispatch"] else where}, job_id=jid))
            elif name == "step_verification":
                out.append(make("laya.verify", ts, src(raw, key), {"attempt": att, "at": "cloud" if k["dispatch"] else where}, job_id=jid))
        k["seen"] = sorted(seen)[-40:]

        # Back to queued after working: an attempt failed and will be retried.
        if j["status"] == "queued" and k["status"] in ("running", "starting"):
            out.append(make("job.failed", now_ms, src(raw, "retry", k["attempt"], now_ms), {"queue": "gpu" if k["dispatch"] else "workflow", "receiveCount": max(1, k["attempt"])}, confidence="inferred", job_id=jid))

        # Terminal status, reported once.
        if j["status"] in TERMINAL and k["status"] not in TERMINAL:
            ts = j["completed"] or now_ms
            if j["status"] == "failed":
                out.append(make("job.dlq", ts, src(raw, "dlq"), {"queue": "gpu" if k["dispatch"] else "workflow"}, job_id=jid))
            elif j["status"] != "cancelled":
                outcome = {"completed": "decided" if k["decision"] else "completed", "needs_review": "needs_review", "rejected": "rejected"}[j["status"]]
                if k["dispatch"] or k["cloud"]:
                    by, conf = "cloud", "observed"
                elif k["home"]:
                    by, conf = "home", "observed"
                else:
                    by, conf = ("home" if tower_stopped else "cloud"), "inferred"
                if j["hasResult"]:
                    out.append(make("s3.result", ts, src(raw, "result"), {}, job_id=jid))
                out.append(make("job.finished", ts + 1, src(raw, "finished"), {"outcome": outcome, "executedBy": by}, confidence=conf, job_id=jid))

        k.update({"status": j["status"], "owner": j["owner"], "updated": j["updated"], "last": now_ms})
        known[jid] = k

    # Forget jobs that left the window long ago.
    for jid in [x for x, v in known.items() if now_ms - int(v.get("last") or 0) > FORGET_MS]:
        del known[jid]
    return out
