import { describe, expect, it } from "vitest";
import { SCENARIOS, buildScenario } from "../data/scenarios";
import { parseEvents, sortEvents, type DashboardEvent } from "./events";
import { reduce, reduceAll } from "./reduce";
import { ReplayCursor, buildTimeline, playToSrc, srcToPlay } from "./replay";
import { initialState, isHome, namedPerQueue, type WorldState } from "./state";
import { CONFIG, fullColdStartSampleSeconds, gpuStartSampleSeconds } from "./timings";

function finalState(events: DashboardEvent[]): WorldState {
  return reduceAll(sortEvents(events), initialState(0));
}

/** Invariants that must hold after every single event of every scenario. */
function checkInvariants(s: WorldState, e: DashboardEvent) {
  const where = `${e.id} (${e.kind})`;
  if (s.vllm.state === "ready") {
    expect(s.gpu.state, where).toBe("running");
    expect(s.gpu.joined, where).toBe(true);
  }
  // Desired drops to 0 just before termination begins, so only launching requires desired=1.
  if (s.gpu.state === "launching") {
    expect(s.asg.desired, where).toBe(1);
  }
  for (const job of Object.values(s.jobs)) {
    if (job.location === "core") {
      expect(job.gate, `${where} job ${job.id}`).toBe("pass");
      expect(s.vllm.state, `${where} job ${job.id}`).toBe("ready");
    }
    if (job.location === "worker" || job.location === "laya") {
      expect(s.cp.state, `${where} job ${job.id}`).toBe("running");
    }
    if (job.outcome === "completed") expect(job.verifyPassed, where).toBe(true);
    // A ticket on the home bench never carries the cloud's lease tag, and vice versa on the tower.
    if (isHome(job.location)) expect(job.lease?.owner, `${where} job ${job.id}`).not.toBe("cloud");
    if (job.location === "worker" || job.location === "core") expect(job.lease?.owner, `${where} job ${job.id}`).not.toBe("home");
  }
  if (s.cp.state === "stopped") {
    expect(s.gpu.state === "running" || s.gpu.state === "launching", where).toBe(false);
  }
}

describe("events", () => {
  it("every scenario produces schema-valid events with unique ids", () => {
    for (const sc of SCENARIOS) {
      const ev = buildScenario(sc.id);
      expect(() => parseEvents(ev)).not.toThrow();
      expect(new Set(ev.map((e) => e.id)).size).toBe(ev.length);
    }
  });
});

describe("reducer", () => {
  it("holds invariants after every event in every scenario", () => {
    for (const sc of SCENARIOS) {
      let s = initialState(0);
      for (const e of sortEvents(buildScenario(sc.id))) {
        s = reduce(s, e);
        checkInvariants(s, e);
      }
    }
  });

  it("is idempotent by event id", () => {
    const ev = buildScenario("cold-gpu");
    const once = finalState(ev);
    const twice = finalState([...ev, ...ev]);
    expect(twice.counters).toEqual(once.counters);
    expect(twice.runtime).toEqual(once.runtime);
  });

  it("every scenario ends asleep with the guard latched", () => {
    for (const sc of SCENARIOS) {
      const s = finalState(buildScenario(sc.id));
      expect(s.cp.state, sc.id).toBe("stopped");
      expect(s.gpu.state, sc.id).toBe("none");
      expect(s.vllm.state, sc.id).toBe("absent");
      expect(s.asg.desired, sc.id).toBe(0);
      expect(s.guardLocked, sc.id).toBe(true);
    }
  });

  it("ends each scenario with the expected outcome", () => {
    const expected: Record<string, Partial<WorldState["counters"]>> = {
      "cold-gpu": { completed: 1 },
      "laya-reject": { rejected: 1 },
      "decision-only": { decided: 1 },
      "needs-review": { needs_review: 1 },
      "retry-dlq": { dlq: 1 },
      prewarm: {},
      "warm-pair": { completed: 2 },
      "home-handles": { completed: 1 },
      "home-forwards": { completed: 1 },
      "home-offline": { rejected: 1 },
      "home-paused": { decided: 1 },
      "alarm-rescue": { decided: 1 },
      "prewarm-skipped": {},
      "retries-queued": { dlq: 1 },
    };
    for (const sc of SCENARIOS) {
      const s = finalState(buildScenario(sc.id));
      const want = { completed: 0, rejected: 0, needs_review: 0, decided: 0, dlq: 0, ...expected[sc.id] };
      const { byExecutor, ...outcomes } = s.counters;
      expect(outcomes, sc.id).toEqual(want);
      // Every finished (not dead-lettered) job is counted once, against the machine that finished it.
      expect(byExecutor.home + byExecutor.cloud, sc.id).toBe(want.completed + want.rejected + want.needs_review + want.decided);
    }
  });

  it("CPU-only scenarios never start the GPU", () => {
    for (const id of ["laya-reject", "decision-only", "prewarm", "home-handles", "home-offline", "home-paused", "alarm-rescue", "prewarm-skipped", "retries-queued"]) {
      const s = finalState(buildScenario(id));
      expect(s.runtime.gpuMs, id).toBe(0);
    }
  });

  it("dead-letters only after maxReceiveCount failures", () => {
    const s = finalState(buildScenario("retry-dlq"));
    const job = Object.values(s.jobs)[0];
    expect(job.location).toBe("gpuDlq");
    expect(job.receiveCount).toBe(CONFIG.maxReceiveCount);
  });

  it("keeps the GPU start inside the documented range and the full cold start longer", () => {
    const gpu = gpuStartSampleSeconds();
    expect(gpu).toBeGreaterThanOrEqual(CONFIG.coldStartSeconds[0]);
    expect(gpu).toBeLessThanOrEqual(CONFIG.coldStartSeconds[1]);
    expect(fullColdStartSampleSeconds()).toBeGreaterThan(CONFIG.coldStartSeconds[1]);
  });

  it("the warm job skips the cold start", () => {
    const ev = sortEvents(buildScenario("warm-pair"));
    const launches = ev.filter((e) => e.kind === "gpu.instance" && e.data.state === "launching");
    expect(launches).toHaveLength(1);
  });
});

describe("live telemetry", () => {
  it("tracks polled queue depth without inventing jobs", () => {
    const ev: DashboardEvent = { id: "q1", ts: 10, kind: "queue.depth", confidence: "observed", data: { queue: "gpu", visible: 2, inFlight: 1 } };
    const s = reduce(initialState(0), ev);
    expect(s.queueDepth.gpu).toEqual({ visible: 2, inFlight: 1 });
    expect(Object.keys(s.jobs)).toHaveLength(0);
    const bad = reduce(s, { ...ev, id: "q2", data: { queue: "nope", visible: 5, inFlight: 0 } });
    expect(bad.queueDepth).toEqual(s.queueDepth);
  });

  it("counts named jobs the worker still holds against their queue", () => {
    const ev = buildScenario("cold-gpu");
    const cursor = new ReplayCursor(buildTimeline(ev), 50);
    for (const e of sortEvents(ev)) {
      const s = cursor.stateAt(e.ts);
      const named = namedPerQueue(s.jobs);
      const live = Object.values(s.jobs).filter((j) => j.step !== "done");
      // A job is counted in at most one main queue at a time, and only while it is not done.
      expect(named.workflow + named.gpu, e.id).toBeLessThanOrEqual(live.length);
    }
    const done = finalState(ev);
    expect(namedPerQueue(done.jobs)).toEqual({ workflow: 0, gpu: 0, workflowDlq: 0, gpuDlq: 0 });
    const dlq = finalState(buildScenario("retry-dlq"));
    expect(namedPerQueue(dlq.jobs).gpuDlq).toBe(1);
  });
});

describe("replay", () => {
  const tl = buildTimeline(buildScenario("cold-gpu"));

  it("compresses long gaps and maps time both ways", () => {
    expect(tl.segments.some((s) => s.compressed)).toBe(true);
    expect(tl.playDuration).toBeLessThan(tl.srcEnd - tl.srcStart);
    for (const p of [0, 1234, tl.playDuration / 3, tl.playDuration / 2, tl.playDuration - 1]) {
      expect(srcToPlay(tl, playToSrc(tl, p))).toBeCloseTo(p, 3);
    }
  });

  it("seeking backward gives the same state as replaying from the start", () => {
    const cursor = new ReplayCursor(tl, 5);
    const end = cursor.stateAt(tl.srcEnd);
    const mid = playToSrc(tl, tl.playDuration * 0.4);
    const viaSeek = cursor.stateAt(mid);
    const fresh = new ReplayCursor(tl, 5).stateAt(mid);
    expect(viaSeek).toEqual(fresh);
    expect(end.cp.state).toBe("stopped");
  });
});

describe("home-primary samples", () => {
  const ev = (id: string) => sortEvents(buildScenario(id));
  const at = (id: string, pick: (e: DashboardEvent) => boolean) => {
    const all = ev(id);
    return reduceAll(all.filter((e) => e.ts <= all.find(pick)!.ts), initialState(0));
  };

  it("no sample wakes the tower without a stale heartbeat, a paused PC, a forward or an alarm first", () => {
    for (const sc of SCENARIOS) {
      let s = initialState(0);
      for (const e of ev(sc.id)) {
        if (e.kind === "cp.state" && e.data.state === "pending") {
          const why = s.home.state === "offline" || s.home.state === "paused" || s.pulses.decision?.kind === "alarm" || Object.values(s.jobs).some((j) => j.step === "forwarding");
          expect(why, `${sc.id} wakes at ${e.id}`).toBe(true);
        }
        s = reduce(s, e);
      }
    }
  });

  it("home PC handles it: inbox, home bench, archive, and nothing in AWS compute moves", () => {
    const s = finalState(buildScenario("home-handles"));
    const j = Object.values(s.jobs)[0];
    expect(j.hops.map((h) => h.to)).toEqual(["arch", "workflow", "home", "homeLaya", "homeModel", "homeLaya", "crate"]);
    expect(j.executedBy).toBe("home");
    expect(s.runtime.cpMs + s.runtime.gpuMs).toBe(0);
    expect(ev("home-handles").some((e) => e.kind === "cp.state")).toBe(false);
  });

  it("home forwards a big job: home bench to the GPU tray, then the cloud finishes it", () => {
    const s = finalState(buildScenario("home-forwards"));
    const j = Object.values(s.jobs)[0];
    const hops = j.hops.map((h) => h.to);
    expect(hops.slice(0, 5)).toEqual(["arch", "workflow", "home", "homeLaya", "gpuQueue"]);
    expect(hops).toContain("core");
    expect(j.executedBy).toBe("cloud");
    expect(j.forwardReason).toBe("laya");
    expect(s.runtime.gpuMs).toBeGreaterThan(0);
  });

  it("offline and paused fall back to the cloud at submit", () => {
    for (const id of ["home-offline", "home-paused"]) {
      const s = at(id, (e) => e.kind === "lambda.invoked" && e.data.action === "wake");
      expect(s.home.state, id).toBe(id === "home-offline" ? "offline" : "paused");
      expect(finalState(buildScenario(id)).counters.byExecutor, id).toEqual({ home: 0, cloud: 1 });
    }
  });

  it("alarm rescue: the lease expires, the alarm rings after the threshold, the cloud takes over", () => {
    const all = ev("alarm-rescue");
    const queued = all.find((e) => e.kind === "job.enqueued")!.ts;
    const ring = all.find((e) => e.kind === "alarm.state" && e.data.state === "ALARM")!.ts;
    expect(ring - queued).toBeGreaterThanOrEqual(CONFIG.workflowAlarmSeconds * 1000 - 1);
    const s = at("alarm-rescue", (e) => e.kind === "lambda.invoked" && e.data.action === "alarm_wake");
    expect(s.pulses.decision?.kind).toBe("alarm");
    const j = Object.values(finalState(all).jobs)[0];
    expect(j.hops.map((h) => h.to)).toContain("worker");
    expect(j.executedBy).toBe("cloud");
    expect(finalState(all).alarms.workflow.state).toBe("OK");
  });

  it("pre-warm skipped: the tick stops at the wake switch and nothing wakes", () => {
    const s = finalState(buildScenario("prewarm-skipped"));
    expect(s.pulses.prewarmSkipped).toBeDefined();
    expect(ev("prewarm-skipped").some((e) => e.kind === "cp.state")).toBe(false);
  });

  it("retries stay queued: attempts 1 and 2 return to the inbox, only attempt 3 dead-letters", () => {
    const all = ev("retries-queued");
    const fails = all.filter((e) => e.kind === "job.failed");
    expect(fails).toHaveLength(CONFIG.maxReceiveCount);
    for (const f of fails.slice(0, -1)) {
      const s = at("retries-queued", (e) => e.id === f.id);
      const j = Object.values(s.jobs)[0];
      expect(j.location).toBe("workflow");
      expect(j.step).toBe("retrying");
      expect(j.outcome).toBeUndefined();
    }
    const j = Object.values(finalState(all).jobs)[0];
    expect(j.location).toBe("workflowDlq");
    expect(j.receiveCount).toBe(CONFIG.maxReceiveCount);
  });
});
