import { describe, expect, it } from "vitest";
import type { DashboardEvent, EventKind } from "./events";
import { reduce, reduceAll } from "./reduce";
import { HOME_LOCATIONS, initialState, isHome, isStill, namedPerQueue, runtimeAt, type JobLocation, type WorldState } from "./state";
import { ticketsByLocation } from "./tickets";
import { CONFIG } from "./timings";

/** Hand-built traces for the home-primary platform (sample scenarios follow in a later phase). */
class T {
  readonly events: DashboardEvent[] = [];
  private n = 0;
  t = 1_000_000;
  at(seconds: number, kind: EventKind, data: DashboardEvent["data"] = {}, jobId?: string, inferred = false) {
    this.t += Math.round(seconds * 1000);
    this.n += 1;
    this.events.push({ id: `h-${String(this.n).padStart(3, "0")}`, ts: this.t, kind, confidence: inferred ? "inferred" : "observed", jobId, data });
    return this;
  }
}

const J = "job-home";

function submit(tr: T, online: boolean) {
  tr.at(0, "ingress.request", { route: "/jobs", jobType: "news_summarization" }, J);
  tr.at(0.08, "lambda.invoked", { action: "enqueue" });
  tr.at(0.05, "job.enqueued", { queue: "workflow" }, J);
  tr.at(0.05, "lambda.invoked", { action: online ? "skip_wake" : "wake" });
}

function homeRun(): T {
  const tr = new T();
  tr.at(0, "home.heartbeat", { online: true, accepting: true, nodes: 1 });
  submit(tr, true);
  tr.at(2, "job.leased", { owner: "home", queue: "workflow" }, J);
  tr.at(1, "laya.gate", { result: "pass" }, J); // no `at`: follows the lease
  tr.at(6, "job.generate", { attempt: 1, at: "home" }, J);
  tr.at(24, "laya.verify", { attempt: 1, passed: true, at: "home" }, J);
  tr.at(1, "s3.result", {}, J);
  tr.at(0.1, "job.finished", { outcome: "completed" }, J);
  return tr;
}

function forwardRun(): T {
  const tr = new T();
  tr.at(0, "home.heartbeat", { online: true, accepting: true, nodes: 1 });
  submit(tr, true);
  tr.at(2, "job.leased", { owner: "home", queue: "workflow" }, J);
  tr.at(1, "laya.gate", { result: "pass", at: "home" }, J);
  tr.at(0.5, "job.forwarded", { reason: "laya" }, J);
  tr.at(0.2, "lambda.invoked", { action: "wake" });
  tr.at(0.1, "cp.state", { state: "pending" });
  tr.at(60, "cp.state", { state: "running" });
  tr.at(200, "job.leased", { owner: "cloud", queue: "gpu" }, J);
  tr.at(1, "job.generate", { attempt: 1 }, J);
  tr.at(11, "laya.verify", { attempt: 1, passed: true }, J);
  tr.at(0.3, "s3.result", {}, J);
  tr.at(0.05, "job.finished", { outcome: "completed" }, J);
  return tr;
}

const places = (w: WorldState) => w.jobs[J].hops.map((h) => h.to);

/** Every pair of consecutive hops of every job, across every intermediate state. */
function allSteps(events: DashboardEvent[], check: (s: WorldState, e: DashboardEvent) => void) {
  let s = initialState(0);
  for (const e of events) {
    s = reduce(s, e);
    check(s, e);
  }
  return s;
}

describe("home PC path", () => {
  it("a job the home PC handles goes inbox -> home bench -> archive and nothing in AWS compute moves", () => {
    const s = reduceAll(homeRun().events, initialState(0));
    expect(places(s)).toEqual(["arch", "workflow", "home", "homeLaya", "homeModel", "homeLaya", "crate"]);
    expect(s.jobs[J].executedBy).toBe("home");
    expect(s.jobs[J].lease).toBeUndefined();
    expect(s.counters.byExecutor).toEqual({ home: 1, cloud: 0 });
    expect(s.cp.state).toBe("stopped");
    expect(s.runtime.cpMs + s.runtime.gpuMs).toBe(0);
    expect(s.runtime.homeMs).toBeGreaterThan(30_000);
    expect(s.gpu.lastWorkAt).toBeUndefined();
    expect(s.home.state).toBe("online");
    expect(s.pulses.decision?.kind).toBe("skip");
  });

  it("the home PC is busy while a job is on its bench, and its busy time accrues", () => {
    const ev = homeRun().events;
    const gen = ev.find((e) => e.kind === "job.generate")!;
    const mid = reduceAll(ev.filter((e) => e.ts <= gen.ts), initialState(0));
    expect(mid.home.state).toBe("busy");
    expect(isStill(mid, gen.ts + 60_000)).toBe(false);
    expect(runtimeAt(mid, gen.ts + 10_000).homeMs).toBeGreaterThan(mid.runtime.homeMs);
  });

  it("counts a home-held message once against the workflow queue, so live depth draws no extra ticket", () => {
    allSteps(homeRun().events, (s, e) => {
      const named = namedPerQueue(s.jobs);
      const open = Object.values(s.jobs).filter((j) => j.step !== "done").length;
      expect(named.workflow + named.gpu, e.id).toBeLessThanOrEqual(open);
      if (isHome(s.jobs[J]?.location ?? "arch")) expect(named.workflow, e.id).toBe(1);
    });
    const ev = homeRun().events;
    const lease = ev.find((e) => e.kind === "job.leased")!;
    const s = reduceAll(
      [...ev.filter((e) => e.ts <= lease.ts), { id: "qd", ts: lease.ts + 1, kind: "queue.depth", confidence: "observed", data: { queue: "workflow", visible: 0, inFlight: 1 } }],
      initialState(0),
    );
    expect(Object.values(s.anon).filter((a) => a.location === "workflow")).toHaveLength(0);
  });

  it("a job is at exactly one place after every event", () => {
    for (const tr of [homeRun(), forwardRun()]) {
      allSteps(tr.events, (s, e) => {
        const byLoc = ticketsByLocation(s);
        const total = [...byLoc.values()].reduce((n, l) => n + l.filter((j) => j.id === J).length, 0);
        if (s.jobs[J]) expect(total, e.id).toBe(1);
      });
    }
  });

  it("a forwarded job's ticket goes home -> GPU tray, never home -> archive", () => {
    const s = reduceAll(forwardRun().events, initialState(0));
    const hops = places(s);
    expect(hops).toEqual(["arch", "workflow", "home", "homeLaya", "gpuQueue", "core", "laya", "crate"]);
    for (let i = 1; i < hops.length; i += 1) {
      if (isHome(hops[i - 1])) expect(["gpuQueue", ...HOME_LOCATIONS] as JobLocation[]).toContain(hops[i]);
    }
    expect(s.jobs[J].forwardReason).toBe("laya");
    expect(s.jobs[J].executedBy).toBe("cloud");
    expect(s.counters.byExecutor).toEqual({ home: 0, cloud: 1 });
    expect(s.gpu.lastWorkAt).toBeDefined();
  });

  it("the forwarded job's workflow message leaves the inbox count; it counts in the GPU queue instead", () => {
    const ev = forwardRun().events;
    const fwd = ev.find((e) => e.kind === "job.forwarded")!;
    const s = reduceAll(ev.filter((e) => e.ts <= fwd.ts), initialState(0));
    expect(namedPerQueue(s.jobs)).toMatchObject({ workflow: 0, gpu: 1 });
    expect(s.jobs[J].lease).toBeUndefined();
    expect(s.jobs[J].step).toBe("forwarding");
  });

  it("a lease the poll reads late only clips the tag on; it never moves the ticket back", () => {
    const tr = new T();
    tr.at(0, "home.heartbeat", { online: true, accepting: true, nodes: 1 });
    submit(tr, true);
    tr.at(2, "laya.gate", { result: "pass", at: "home" }, J);
    tr.at(1, "job.generate", { attempt: 1, at: "home" }, J);
    tr.at(30, "job.leased", { owner: "home", queue: "workflow" }, J, true);
    const s = reduceAll(tr.events, initialState(0));
    expect(s.jobs[J].location).toBe("homeModel");
    expect(s.jobs[J].lease?.owner).toBe("home");
  });

  it("a stalled home job is taken over by the cloud after its lease expires", () => {
    const tr = new T();
    tr.at(0, "home.heartbeat", { online: true, accepting: true, nodes: 1 });
    submit(tr, true);
    tr.at(2, "job.leased", { owner: "home", queue: "workflow" }, J);
    tr.at(1, "laya.gate", { result: "pass", at: "home" }, J);
    tr.at(CONFIG.heartbeatStaleSeconds, "home.heartbeat", { online: false, accepting: false, nodes: 0 });
    tr.at(CONFIG.workflowLeaseSeconds, "job.leased", { owner: "none", queue: "workflow" }, J, true);
    const stalled = reduceAll(tr.events, initialState(0));
    expect(stalled.jobs[J].location).toBe("homeLaya");
    expect(stalled.home.state).toBe("offline");
    tr.at(CONFIG.workflowAlarmSeconds, "alarm.state", { queue: "workflow", state: "ALARM" });
    tr.at(0.01, "lambda.invoked", { action: "alarm_wake" });
    tr.at(0.1, "cp.state", { state: "pending" });
    tr.at(60, "cp.state", { state: "running" });
    tr.at(40, "job.leased", { owner: "cloud", queue: "workflow" }, J);
    const s = reduceAll(tr.events, initialState(0));
    expect(s.jobs[J].location).toBe("worker");
    expect(s.jobs[J].lease?.owner).toBe("cloud");
    expect(s.pulses.decision?.kind).toBe("alarm");
    expect(s.alarms.workflow.state).toBe("ALARM");
  });

  it("a failed attempt returns to the inbox, keeps the job queued and drops the lease", () => {
    const tr = new T();
    tr.at(0, "home.heartbeat", { online: true, accepting: true, nodes: 1 });
    submit(tr, true);
    tr.at(2, "job.leased", { owner: "home", queue: "workflow" }, J);
    tr.at(1, "job.failed", { queue: "workflow", receiveCount: 1 }, J);
    const s = reduceAll(tr.events, initialState(0));
    expect(s.jobs[J].location).toBe("workflow");
    expect(s.jobs[J].step).toBe("retrying");
    expect(s.jobs[J].lease).toBeUndefined();
    expect(s.counters.dlq).toBe(0);
  });
});

describe("wake decisions and alarms", () => {
  it("the alarm cannot wake without an ALARM event", () => {
    const quiet = reduce(initialState(0), { id: "a1", ts: 10, kind: "lambda.invoked", confidence: "observed", data: { action: "alarm_wake" } });
    expect(quiet.pulses.decision).toBeUndefined();
    const ok = reduce(initialState(0), { id: "a0", ts: 5, kind: "alarm.state", confidence: "observed", data: { queue: "gpu", state: "OK" } });
    expect(reduce(ok, { id: "a1", ts: 10, kind: "lambda.invoked", confidence: "observed", data: { action: "alarm_wake" } }).pulses.decision).toBeUndefined();
    const ringing = reduce(initialState(0), { id: "a0", ts: 5, kind: "alarm.state", confidence: "observed", data: { queue: "gpu", state: "ALARM" } });
    expect(reduce(ringing, { id: "a1", ts: 10, kind: "lambda.invoked", confidence: "observed", data: { action: "alarm_wake" } }).pulses.decision?.kind).toBe("alarm");
  });

  it("ignores alarm events for unknown queues or states", () => {
    const s = reduce(initialState(0), { id: "x", ts: 5, kind: "alarm.state", confidence: "observed", data: { queue: "dlq", state: "ALARM" } });
    expect(s.alarms).toEqual(initialState(0).alarms);
  });

  it("marks a pre-warm skipped only when the skip follows the morning tick", () => {
    const at = (id: string, ts: number, kind: EventKind, data: DashboardEvent["data"] = {}): DashboardEvent => ({ id, ts, kind, confidence: "observed", data });
    const skipped = reduceAll([at("p", 1000, "ingress.prewarm"), at("k", 1200, "lambda.invoked", { action: "skip_wake" })], initialState(0));
    expect(skipped.pulses.prewarmSkipped).toBe(1200);
    expect(skipped.cp.state).toBe("stopped");
    const submitSkip = reduceAll([at("p", 1000, "ingress.prewarm"), at("k", 60_000, "lambda.invoked", { action: "skip_wake" })], initialState(0));
    expect(submitSkip.pulses.prewarmSkipped).toBeUndefined();
  });
});

describe("home heartbeat", () => {
  const hb = (id: string, ts: number, online: boolean, accepting: boolean): DashboardEvent => ({ id, ts, kind: "home.heartbeat", confidence: "observed", data: { online, accepting, nodes: online ? 1 : 0 } });

  it("maps readings to offline, online and paused, and keeps the last time it was seen", () => {
    expect(initialState(0).home.state).toBe("offline");
    let s = reduce(initialState(0), hb("1", 100, true, true));
    expect(s.home).toMatchObject({ state: "online", lastSeen: 100, nodes: 1, confidence: "observed" });
    s = reduce(s, hb("2", 200, true, false));
    expect(s.home.state).toBe("paused");
    s = reduce(s, hb("3", 300, false, false));
    // Readings arrive on change only, so it was seen until the reading that found it gone.
    expect(s.home).toMatchObject({ state: "offline", lastSeen: 300, since: 300 });
    s = reduce(s, hb("4", 400, false, false));
    expect(s.home.lastSeen).toBe(300);
  });

  it("every heartbeat pulses the ledger, as a DynamoDB write", () => {
    expect(reduce(initialState(0), hb("1", 100, true, true)).pulses.ledger).toBe(100);
  });

  it("is idempotent and tolerates duplicates out of order", () => {
    const ev = forwardRun().events;
    const once = reduceAll(ev, initialState(0));
    const doubled = reduceAll([...ev, ...[...ev].reverse()], initialState(0));
    expect(doubled.counters).toEqual(once.counters);
    expect(doubled.jobs).toEqual(once.jobs);
    expect(doubled.runtime).toEqual(once.runtime);
  });
});
