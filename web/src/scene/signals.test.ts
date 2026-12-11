import { describe, expect, it } from "vitest";
import type { DashboardEvent } from "../model/events";
import { reduceAll } from "../model/reduce";
import { initialState } from "../model/state";
import { pulseFor, pulseWindows, routeOf, signalArrival } from "./signals";
import { SignalWorld, signalEvents } from "./signalWorld";

const event = (kind: DashboardEvent["kind"], data: DashboardEvent["data"], ts = 1000, id: string = kind): DashboardEvent =>
  ({ id, kind, data, ts, confidence: "observed" });

describe("signal arrival timing", () => {
  it.each([
    event("guard.latch", { locked: false }),
    event("cp.state", { state: "pending" }),
    event("keda.scale", { replicas: 1 }),
    event("ebs.attached", { attached: true }),
    event("node.joined", { joined: true }),
    event("ssm.session", { open: true }),
  ])("holds $kind until its signal arrives, including after seeking backward", (e) => {
    const history = [e];
    const base = reduceAll(history, initialState());
    const visual = new SignalWorld();
    const arrival = signalArrival(e, history);
    const fields = (w: ReturnType<SignalWorld["at"]>) => [w.guardLocked, w.cp.state, w.keda.replicas, w.gpu.ebsAttached, w.gpu.joined, w.ssmOpen];
    expect(arrival).toBeGreaterThan(e.ts);
    expect(fields(visual.at(base, history, arrival - 1))).toEqual(fields(initialState()));
    expect(fields(visual.at(base, history, arrival))).toEqual(fields(base));
    expect(fields(visual.at(base, history, e.ts))).toEqual(fields(initialState()));
  });

  it("keeps rapidly reversed guard commands in source order", () => {
    const events = [event("guard.latch", { locked: true }, 1000, "z"), event("guard.latch", { locked: false }, 1001, "a")];
    const scheduled = signalEvents(events);
    expect(scheduled[1].ts).toBeGreaterThan(scheduled[0].ts);
    const base = reduceAll(events, initialState());
    expect(new SignalWorld().at(base, events, scheduled[1].ts + 1).guardLocked).toBe(false);
  });

  it("waits for ingress before flashing the wake switch", () => {
    const ingress = event("ingress.prewarm", {});
    const invoke = event("lambda.invoked", {}, 1100);
    const events = [ingress, invoke];
    const visual = new SignalWorld();
    const base = reduceAll(events, initialState());
    expect(visual.at(base, events, signalArrival(ingress, events) - 1).pulses.lambda).toBeUndefined();
    expect(visual.at(base, events, signalArrival(ingress, events)).pulses.lambda).toBe(signalArrival(ingress, events));
  });

  it("sends nothing out of the wake switch before the request has reached it", () => {
    const ingress = event("ingress.request", { route: "/jobs" }, 1000, "i");
    const wakeTower = event("cp.state", { state: "pending" }, 1180, "w");
    const unlock = event("guard.latch", { locked: false }, 1480, "g");
    const events = [ingress, wakeTower, unlock];
    const win = pulseWindows(events);
    const reached = win.get("i")!.arrive;
    expect(win.get("w")!.depart).toBeGreaterThanOrEqual(reached);
    expect(win.get("g")!.depart).toBeGreaterThanOrEqual(reached);
    // The tower lights only when the wake pulse that left after the request gets there.
    const base = reduceAll(events, initialState());
    const shown = new SignalWorld();
    expect(shown.at(base, events, win.get("w")!.arrive - 1).cp.state).toBe("stopped");
    expect(shown.at(base, events, win.get("w")!.arrive).cp.state).toBe("pending");
  });
});

describe("home PC and alarm signals", () => {
  it("connects every new pulse's stops along drawn cables", () => {
    for (const e of [
      event("home.heartbeat", { online: true, accepting: true, nodes: 1 }),
      event("job.forwarded", { reason: "laya" }),
      event("lambda.invoked", { action: "skip_wake" }),
      event("alarm.state", { queue: "workflow", state: "ALARM" }),
      event("alarm.state", { queue: "gpu", state: "ALARM" }),
    ]) {
      const spec = pulseFor(e)!;
      expect(spec, e.kind).not.toBeNull();
      expect(routeOf(spec.stops).len, e.kind).toBeGreaterThan(0);
    }
  });

  it("sends nothing for a silent heartbeat, a quiet alarm or an enqueue", () => {
    expect(pulseFor(event("home.heartbeat", { online: false }))).toBeNull();
    expect(pulseFor(event("alarm.state", { queue: "gpu", state: "OK" }))).toBeNull();
    expect(pulseFor(event("lambda.invoked", { action: "enqueue" }))).toBeNull();
  });

  it("wakes the tower only after the bell's signal has reached the wake switch", () => {
    const bell = event("alarm.state", { queue: "workflow", state: "ALARM" }, 1000, "b");
    const wakeTower = event("cp.state", { state: "pending" }, 1010, "w");
    const win = pulseWindows([bell, wakeTower]);
    expect(win.get("w")!.depart).toBeGreaterThanOrEqual(win.get("b")!.arrive);
  });
});
