import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { OBJECT_IDS, OBJECTS, type ObjectId } from "../content/components";
import type { DashboardEvent } from "../model/events";
import { buildScenario, SCENARIOS } from "../data/scenarios";
import { reduce } from "../model/reduce";
import { initialState, namedPerQueue } from "../model/state";
import { ticketsByLocation } from "../model/tickets";
import { Schematic } from "./Schematic";
import { describe as describeObject } from "./describe";
import { BOX_H, BOX_W, TALL_ORDER, layout, links, type Rect } from "./schematicLayout";
import { boxViews, statusOf, summaryLines } from "./status";

const overlaps = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const inside = (a: Rect, b: Rect) => a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.h <= b.y + b.h;

describe("2D schematic", () => {
  for (const kind of ["wide", "tall"] as const) {
    it(`${kind} layout places every object once, inside its district, without overlaps`, () => {
      const L = layout(kind);
      expect(Object.keys(L.boxes).sort()).toEqual([...OBJECT_IDS].sort());
      const ids = Object.keys(L.boxes) as (typeof OBJECT_IDS)[number][];
      ids.forEach((a, i) => {
        const d = L.districts.find((x) => x.district.objects.includes(a))!;
        expect(inside(L.boxes[a], d), a).toBe(true);
        ids.slice(i + 1).forEach((b) => expect(overlaps(L.boxes[a], L.boxes[b]), `${a} / ${b}`).toBe(false));
      });
      L.districts.forEach((a, i) => L.districts.slice(i + 1).forEach((b) => expect(overlaps(a, b)).toBe(false)));
      expect(L.width).toBeGreaterThanOrEqual(BOX_W);
      expect(L.height).toBeGreaterThanOrEqual(BOX_H);
    });
  }

  it("every object has a short text state at every step of every sample run", () => {
    for (const sc of SCENARIOS) {
      let w = initialState(0);
      for (const e of buildScenario(sc.id)) {
        w = { ...reduce(w, e), t: e.ts };
        for (const id of OBJECT_IDS) {
          const st = statusOf(id, w);
          expect(st.text.length, `${sc.id} ${e.kind} ${id}`).toBeGreaterThan(0);
          expect(st.text.length, st.text).toBeLessThanOrEqual(18);
        }
      }
    }
  });

  it("shows the morning pre-warm as switched off, except while a recorded tick plays", () => {
    let w = initialState(0);
    expect(statusOf("clock", w)).toEqual({ tone: "off", text: "Off since 13 Dec" });
    expect(describeObject("clock", w)).toContain("Switched off since 13 December 2026");
    expect(OBJECTS.clock.alwaysOn).toBe(false);
    w = reduce(w, { id: "tick", ts: 1000, kind: "ingress.prewarm", confidence: "observed", data: {} });
    expect(statusOf("clock", w).text).toBe("Firing");
    expect(statusOf("clock", { ...w, t: 60_000 }).text).toBe("Off since 13 Dec");
  });

  it("shows the same tickets the 3D scene draws, without counting a job twice", () => {
    let w = initialState(0);
    for (const e of buildScenario("warm-pair")) w = reduce(w, e);
    // Polled depth that only covers the named jobs adds no unnamed tickets.
    const named = namedPerQueue(w.jobs);
    w = reduce(w, { id: "poll-dlq", ts: w.t + 1000, kind: "queue.depth", confidence: "observed", data: { queue: "gpuDlq", visible: named.gpuDlq + 2, inFlight: 0 } });
    const t = ticketsByLocation(w);
    expect(t.get("gpuDlq")?.length).toBe(named.gpuDlq + 2);
    expect(statusOf("gpuDlq", w, t)).toEqual({ tone: "fail", text: `${named.gpuDlq + 2} dead letters` });
  });

  it("marks inferred states in text, not only by the dashed outline", () => {
    let w = initialState(0);
    for (const e of buildScenario("cold-gpu")) {
      w = reduce(w, e);
      if (e.kind === "vllm.state" && e.data.state === "ready") break;
    }
    expect(statusOf("vllm", w)).toMatchObject({ text: "Ready", inferred: true });
    expect(statusOf("gpuNode", w)).toMatchObject({ tone: "busy", text: "Running" });
  });

  it("renders a labelled, keyboard-reachable box for every object", () => {
    for (const tall of [false, true]) {
      const html = renderToStaticMarkup(createElement(Schematic, { tall }));
      for (const id of OBJECT_IDS) {
        expect(html).toContain(`data-id="${id}"`);
        expect(html).toContain(`aria-label="${OBJECTS[id].name}: `);
      }
      expect(html.match(/role="button"/g)?.length).toBe(OBJECT_IDS.length);
      expect(html.match(/tabindex="0"/g)?.length).toBe(OBJECT_IDS.length);
    }
  });
});

describe("2D schematic: home PC and state", () => {
  const ev = (id: string, ts: number, kind: DashboardEvent["kind"], data: DashboardEvent["data"] = {}, jobId?: string): DashboardEvent => ({ id, ts, kind, confidence: "observed", jobId, data });

  /** The point a path starts or ends at. */
  const ends = (d: string) => {
    const nums = d.match(/-?\d+(\.\d+)?/g)!.map(Number);
    let x = nums[0];
    let y = nums[1];
    const start = { x, y };
    const cmds = d.match(/[MHV]/g)!.slice(1);
    let i = 2;
    for (const c of cmds) {
      if (c === "H") x = nums[i++];
      else y = nums[i++];
    }
    return { start, end: { x, y } };
  };
  const onEdge = (p: { x: number; y: number }, r: Rect) =>
    p.x >= r.x - 0.01 && p.x <= r.x + r.w + 0.01 && p.y >= r.y - 0.01 && p.y <= r.y + r.h + 0.01 &&
    (Math.abs(p.x - r.x) < 0.01 || Math.abs(p.x - r.x - r.w) < 0.01 || Math.abs(p.y - r.y) < 0.01 || Math.abs(p.y - r.y - r.h) < 0.01);

  it("draws the cross-boundary belts and the wake signal between the right boxes, with right angles only", () => {
    const L = layout("wide");
    const want: Record<string, [ObjectId, ObjectId]> = {
      "inbox-home": ["workflowQueue", "homeNode"],
      "home-archive": ["homeNode", "s3"],
      "home-gpu": ["homeModel", "gpuQueue"],
      "home-wake": ["homeNode", "lambda"],
    };
    const ls = links(L);
    expect(ls.map((l) => l.id).sort()).toEqual(Object.keys(want).sort());
    for (const l of ls) {
      const { start, end } = ends(l.d);
      const [from, to] = want[l.id];
      expect(onEdge(start, L.boxes[from]), `${l.id} starts on ${from}`).toBe(true);
      expect(onEdge(end, L.boxes[to]), `${l.id} ends on ${to}`).toBe(true);
      expect(l.d).toMatch(/^M [\d. -]+( [HV] [\d.-]+)+$/);
    }
    expect(ls.find((l) => l.id === "home-wake")!.kind).toBe("signal");
  });

  it("on phones stacks the districts in the order work flows: front door, inbox, home, cloud, archive", () => {
    expect(TALL_ORDER.slice(0, 6)).toEqual(["always", "queues", "home", "cp", "gpu", "archive"]);
    const L = layout("tall");
    const y = (id: string) => L.districts.find((d) => d.district.id === id)!.y;
    expect(y("queues")).toBeLessThan(y("home"));
    expect(y("home")).toBeLessThan(y("cp"));
    expect(y("gpu")).toBeLessThan(y("archive"));
    const html = renderToStaticMarkup(createElement(Schematic, { tall: true }));
    expect(html).not.toContain('class="link');
  });

  it("writes the home PC's state as text, not only colour", () => {
    let w = initialState(0);
    expect(statusOf("homeNode", w)).toMatchObject({ tone: "off", text: "Offline", inferred: true });
    w = reduce(w, ev("h1", 1_000, "home.heartbeat", { online: true, accepting: true, nodes: 1 }));
    w = { ...w, t: 13_000 };
    expect(statusOf("homeNode", w)).toEqual({ tone: "idle", text: "Online, accepting", inferred: false });
    expect(summaryLines(w)[0]).toBe("Home PC: online, accepting");
    expect(describeObject("homeNode", w)).toBe("Home PC: online, accepting.");
    w = reduce(w, ev("h2", 14_000, "home.heartbeat", { online: true, accepting: false, nodes: 1 }));
    expect(statusOf("homeNode", w).text).toBe("Paused");
    expect(summaryLines(w)[0]).toContain("online, paused");
    w = { ...reduce(w, ev("h3", 20_000, "home.heartbeat", { online: false, accepting: false, nodes: 0 })), t: 32_000 };
    expect(summaryLines(w)[0]).toBe("Home PC: offline · last seen 12 s");
    expect(describeObject("homeNode", w)).toBe("Home PC: offline · last seen 12 s ago.");
  });

  it("puts a job on the home bench in the home boxes and counts it once", () => {
    let w = initialState(0);
    w = reduce(w, ev("h1", 1_000, "home.heartbeat", { online: true, accepting: true, nodes: 1 }));
    w = reduce(w, ev("r", 2_000, "ingress.request", { route: "/jobs" }, "job-a"));
    w = reduce(w, ev("q", 2_100, "job.enqueued", { queue: "workflow" }, "job-a"));
    w = reduce(w, ev("s", 2_200, "lambda.invoked", { action: "skip_wake" }));
    expect(statusOf("lambda", { ...w, t: 2_300 })).toEqual({ tone: "idle", text: "Skip: home online" });
    w = reduce(w, ev("l", 3_000, "job.leased", { owner: "home", queue: "workflow" }, "job-a"));
    w = reduce(w, ev("g", 4_000, "job.generate", { attempt: 1, at: "home" }, "job-a"));
    const v = boxViews(w);
    expect(v.homeModel.total).toBe(1);
    expect(v.workflowQueue.total + v.homeNode.total + v.homeLaya.total).toBe(0);
    expect(statusOf("homeNode", w).text).toBe("Working");
    expect(statusOf("homeModel", w).text).toBe("Generating");
    expect(statusOf("ledger", { ...w, t: 60_000 }).text).toBe("1 lease held");
  });

  it("shows each alarm bell's state and its inferred age gauge as text", () => {
    let w = initialState(0);
    w = reduce(w, ev("r", 1_000, "ingress.request", { route: "/jobs" }, "job-a"));
    w = reduce(w, ev("q", 1_000, "job.enqueued", { queue: "workflow" }, "job-a"));
    w = { ...w, t: 1_000 + 330_000 };
    expect(statusOf("workflowAlarm", w)).toEqual({ tone: "warn", text: "Age 5:30/10:00", inferred: true });
    expect(statusOf("gpuAlarm", w)).toEqual({ tone: "always", text: "Quiet" });
    w = reduce(w, ev("a", 601_000, "alarm.state", { queue: "workflow", state: "ALARM" }));
    expect(statusOf("workflowAlarm", w)).toMatchObject({ tone: "fail", text: "Ringing" });
    expect(summaryLines(w)[2]).toBe("Alarms: inbox ringing, GPU queue OK");
  });
});
