import { describe, expect, it } from "vitest";
import { buildScenario, SCENARIOS } from "../data/scenarios";
import { useDashboard, TOUR_AFTER_MS } from "../store";
import { OBJECT_IDS } from "./components";
import { TOUR, stopTime } from "./tour";

/** Same families the telemetry redaction scanner blocks: ARNs, account ids, resource ids, IPs, URLs. */
const FORBIDDEN_TEXT = [/arn:aws/i, /\d{12}/, /(i|vol|subnet|vpc|sg|asg)-[0-9a-f]{6,}/i, /\d{1,3}(\.\d{1,3}){3}/, /https?:\/\//i, /execute-api/i];

describe("guided tour", () => {
  it("every stop names a real scenario, object and anchor event", () => {
    expect(TOUR.length).toBe(19);
    for (const stop of TOUR) {
      expect(SCENARIOS.some((s) => s.id === stop.scenario)).toBe(true);
      if (stop.objectId) expect(OBJECT_IDS).toContain(stop.objectId);
      expect(stopTime(stop, buildScenario(stop.scenario)), stop.title).not.toBeNull();
    }
  });

  it("stops in the same scenario move forward in time", () => {
    let prev = { scenario: "", ts: -Infinity };
    for (const stop of TOUR) {
      const ts = stopTime(stop, buildScenario(stop.scenario))!;
      if (stop.scenario === prev.scenario) expect(ts, stop.title).toBeGreaterThanOrEqual(prev.ts);
      prev = { scenario: stop.scenario, ts };
    }
  });

  it("copy is public-safe", () => {
    for (const stop of TOUR) for (const re of FORBIDDEN_TEXT) expect(`${stop.title} ${stop.caption}`).not.toMatch(re);
  });

  it("lands on each stop with its event applied and its object framed", () => {
    useDashboard.setState({ reducedMotion: true });
    TOUR.forEach((stop, i) => {
      useDashboard.getState().tourGo(i);
      const s = useDashboard.getState();
      expect(s.tour).toBe(i);
      expect(s.mode).toBe("replay");
      expect(s.source).toEqual({ kind: "sample", id: stop.scenario });
      expect(s.selected).toBe(stop.objectId);
      expect(s.playing).toBe(false);
      const ts = stopTime(stop, s.timeline.events)!;
      expect(s.history[s.history.length - 1].ts).toBeGreaterThanOrEqual(ts);
    });
    // The home stops really leave AWS asleep.
    const asleep = TOUR.findIndex((t) => t.title === "The cloud stays asleep");
    useDashboard.getState().tourGo(asleep);
    expect(useDashboard.getState().world.cp.state).toBe("stopped");
    expect(useDashboard.getState().world.counters.byExecutor.home).toBe(1);
    // The reject stop really shows a rejection, and the GPU never woke.
    const reject = TOUR.findIndex((t) => t.scenario === "laya-reject");
    useDashboard.getState().tourGo(reject);
    expect(useDashboard.getState().world.gpu.state).toBe("none");
    useDashboard.getState().endTour();
    expect(useDashboard.getState().tour).toBeNull();
  });

  it("with motion, plays a lead-in and pauses just after the stop's event", () => {
    useDashboard.setState({ reducedMotion: false });
    const cassette = TOUR.findIndex((t) => t.title === "The cassette arrives");
    useDashboard.getState().tourGo(cassette);
    let s = useDashboard.getState();
    expect(s.playing).toBe(true);
    const until = s.playUntil!;
    for (let k = 0; k < 400 && useDashboard.getState().playing; k += 1) useDashboard.getState().tick(50);
    s = useDashboard.getState();
    expect(s.playing).toBe(false);
    expect(s.play).toBe(until);
    const ts = stopTime(TOUR[cassette], s.timeline.events)!;
    expect(s.world.gpu.state).toBe("running");
    expect(s.now).toBeGreaterThan(ts);
    expect(TOUR_AFTER_MS).toBeGreaterThan(0);
  });

  it("leaving for Live or another run ends the tour", () => {
    useDashboard.getState().tourGo(2);
    useDashboard.getState().setMode("live");
    expect(useDashboard.getState().tour).toBeNull();
    useDashboard.getState().tourGo(2);
    useDashboard.getState().loadSource("sample:prewarm");
    expect(useDashboard.getState().tour).toBeNull();
  });
});
