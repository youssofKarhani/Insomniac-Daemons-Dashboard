import type { Confidence } from "./events";

export type CpState = "stopped" | "pending" | "running" | "stopping";
export type GpuState = "none" | "launching" | "running" | "terminating" | "launch_failed";
export type VllmState = "absent" | "pending" | "loading" | "ready";
export type Market = "on-demand" | "spot";
/** Which machine works on a job: the home PC (off AWS) or the AWS control plane and GPU. */
export type Executor = "home" | "cloud";
/** offline: heartbeat stale or missing; paused: beating but accepting_jobs=false; busy: online with a job on its bench. */
export type HomeState = "offline" | "online" | "paused" | "busy";
export type AlarmState = "OK" | "ALARM" | "INSUFFICIENT_DATA";
export type AlarmQueue = "workflow" | "gpu";

/** Where a job's ticket sits in the scene. Each maps to an anchor in the world layout. */
export type JobLocation =
  | "arch"
  | "workflow"
  | "worker"
  | "laya"
  | "gpuQueue"
  | "core"
  | "crate"
  | "workflowDlq"
  | "gpuDlq"
  // The home PC's bench: intake (leased), its Laya slot (CPU) and its Ollama/llama3 slot (GPU).
  | "home"
  | "homeLaya"
  | "homeModel";

/** Locations on the home PC's bench. A job there is worked on off AWS. */
export const HOME_LOCATIONS: readonly JobLocation[] = ["home", "homeLaya", "homeModel"];
export const isHome = (loc: JobLocation) => HOME_LOCATIONS.includes(loc);

export type JobStep =
  | "arrived"
  | "queued"
  | "picked"
  | "scanning"
  | "waiting_gpu"
  | "generating"
  | "verifying"
  | "retrying"
  | "forwarding"
  | "done";

export type QueueName = "workflow" | "gpu" | "workflowDlq" | "gpuDlq";
export const QUEUE_LOCATION: Record<QueueName, JobLocation> = {
  workflow: "workflow",
  gpu: "gpuQueue",
  workflowDlq: "workflowDlq",
  gpuDlq: "gpuDlq",
};

/**
 * Named jobs whose message still counts in each queue's depth: waiting in the tray, or
 * held in flight by the worker (being scanned, waiting for or using the GPU). Live
 * telemetry draws unnamed tickets only for depth beyond these, so no job appears twice.
 */
const HELD_AT: Record<QueueName, JobLocation[]> = {
  // A workflow message the home PC is working on stays in flight in the workflow queue.
  workflow: ["workflow", "worker", "laya", "home", "homeLaya", "homeModel"],
  gpu: ["gpuQueue", "core"],
  workflowDlq: ["workflowDlq"],
  gpuDlq: ["gpuDlq"],
};

export function namedPerQueue(jobs: Record<string, JobView>): Record<QueueName, number> {
  const out: Record<QueueName, number> = { workflow: 0, gpu: 0, workflowDlq: 0, gpuDlq: 0 };
  for (const j of Object.values(jobs)) {
    for (const q of Object.keys(HELD_AT) as QueueName[]) {
      if (HELD_AT[q].includes(j.location) && (j.step !== "done" || q === "workflowDlq" || q === "gpuDlq")) out[q] += 1;
    }
  }
  return out;
}

/**
 * Age of the oldest message the queue-age alarm would see, from the tickets the dashboard knows
 * about: a named job counts from when it was first queued there (SQS keeps a message's age across
 * receives, and the platform assumes in-flight messages count too), an unnamed ticket from when the
 * poll first drew it. Inferred: the real metric is not polled.
 */
export function oldestAgeMs(w: Pick<WorldState, "jobs" | "anon" | "t">, q: "workflow" | "gpu"): number {
  let oldest: number | undefined;
  const take = (at: number | undefined) => {
    if (at !== undefined && (oldest === undefined || at < oldest)) oldest = at;
  };
  for (const j of Object.values(w.jobs)) {
    if (j.step === "done" || !HELD_AT[q].includes(j.location)) continue;
    take(q === "workflow" ? j.hops.find((h) => h.to === "workflow")?.at ?? j.enqueuedAt : j.hops.find((h) => h.to === "gpuQueue")?.at);
  }
  for (const a of Object.values(w.anon)) if (a.queue === q && a.location === QUEUE_LOCATION[q]) take(a.hops[0]?.at);
  return oldest === undefined ? 0 : Math.max(0, w.t - oldest);
}

export type Outcome ="completed" | "rejected" | "needs_review" | "decided" | "dlq";

/** One move of a job's ticket: where it went and the source time of the event that moved it. */
export interface Hop {
  to: JobLocation;
  at: number;
}

export interface JobView {
  id: string;
  jobType: string;
  location: JobLocation;
  step: JobStep;
  /** True while a GPU-queue message is held by the worker but not yet being generated. */
  inFlight: boolean;
  gate?: "pass" | "reject" | "decision";
  attempts: number;
  receiveCount: number;
  verifyPassed?: boolean;
  outcome?: Outcome;
  enqueuedAt: number;
  finishedAt?: number;
  /** Order within its location, for stacking tickets. */
  seq: number;
  /** Every move so far, oldest first. The scene replays them along the belts. */
  hops: Hop[];
  /** Set on unnamed tickets: the queue whose polled depth they stand for. */
  queue?: QueueName;
  /** Its place in the archive's pile, numbered in arrival order and never reused. */
  archiveSlot?: number;
  /** The DynamoDB lease while one is held: whose tag is clipped on the ticket, and since when. */
  lease?: { owner: Executor; at: number };
  /** Who finished it. Observed when the source says so, otherwise derived from where it was worked on. */
  executedBy?: Executor;
  /** Why the home PC forwarded it to the GPU queue, when known (sample runs only today). */
  forwardReason?: "alias" | "context" | "laya";
}

export interface HomeView {
  state: HomeState;
  since: number;
  /** Heartbeat reading: any node beating and fresh (< heartbeatStaleSeconds). */
  online: boolean;
  /** accepting_jobs on the heartbeat; false while paused (e.g. gaming). */
  accepting: boolean;
  /** Source time of the last heartbeat reading that showed a node online. */
  lastSeen?: number;
  /** Number of home nodes beating. A count only; names are never published. */
  nodes: number;
  /** Inferred until a heartbeat reading has arrived. */
  confidence: Confidence;
}

export interface AlarmView {
  state: AlarmState;
  since: number;
  confidence: Confidence;
}

export interface Counters extends Record<Outcome, number> {
  /** Finished jobs (not dead-lettered) by the machine that finished them. */
  byExecutor: Record<Executor, number>;
}

export interface WorldState {
  /** Source time of the playhead (ms). Set by the caller after reducing. */
  t: number;
  cp: { state: CpState; since: number; podsReady: boolean; podsConfidence: Confidence };
  gpu: {
    state: GpuState;
    since: number;
    market: Market;
    ebsAttached: boolean;
    joined: boolean;
    spotWarningAt?: number;
    /** Source time of the last finished GPU work, for the cooldown ring. */
    lastWorkAt?: number;
  };
  vllm: { state: VllmState; since: number; confidence: Confidence };
  asg: { desired: 0 | 1; by: string; since: number };
  keda: { replicas: 0 | 1; since: number };
  guardLocked: boolean;
  watchdogIdleSince?: number;
  ssmOpen: boolean;
  home: HomeView;
  /** The two queue-age safety-net alarms. */
  alarms: Record<AlarmQueue, AlarmView>;
  /** Last time each always-on piece flashed. */
  pulses: {
    gateway?: number;
    route?: string;
    lambda?: number;
    clock?: number;
    crate?: number;
    /** A write to the DynamoDB job table (job record, step, lease, heartbeat). */
    ledger?: number;
    /** The wake switch's decision after checking the heartbeat (or acting on an alarm). */
    decision?: { kind: "wake" | "skip" | "alarm"; at: number };
    /** A morning pre-warm that stopped at the wake switch because the home PC was online. */
    prewarmSkipped?: number;
  };
  jobs: Record<string, JobView>;
  /**
   * Unnamed tickets for polled depth beyond the named jobs. They ride in from the front door
   * when the depth rises and leave for the archive when it falls, like any other ticket.
   */
  anon: Record<string, JobView>;
  anonSeq: number;
  /** Tickets that have reached the archive so far (the next archive slot). */
  archived: number;
  /** Polled queue counts. Live telemetry knows how many messages wait, not which jobs they are. */
  queueDepth: Record<QueueName, { visible: number; inFlight: number }>;
  counters: Counters;
  /** Accumulated running time, for cost estimates. homeMs: the home PC busy with a job (not billed by AWS). */
  runtime: { gpuMs: number; cpMs: number; homeMs: number };
  lastEventId?: string;
  lastEventTs?: number;
  seen: Record<string, true>;
  seq: number;
}

export function initialState(t = 0): WorldState {
  return {
    t,
    cp: { state: "stopped", since: t, podsReady: false, podsConfidence: "inferred" },
    gpu: { state: "none", since: t, market: "on-demand", ebsAttached: false, joined: false },
    vllm: { state: "absent", since: t, confidence: "inferred" },
    asg: { desired: 0, by: "initial", since: t },
    keda: { replicas: 0, since: t },
    guardLocked: true,
    ssmOpen: false,
    home: { state: "offline", since: t, online: false, accepting: false, nodes: 0, confidence: "inferred" },
    alarms: {
      workflow: { state: "OK", since: t, confidence: "inferred" },
      gpu: { state: "OK", since: t, confidence: "inferred" },
    },
    pulses: {},
    jobs: {},
    anon: {},
    anonSeq: 0,
    archived: 0,
    queueDepth: {
      workflow: { visible: 0, inFlight: 0 },
      gpu: { visible: 0, inFlight: 0 },
      workflowDlq: { visible: 0, inFlight: 0 },
      gpuDlq: { visible: 0, inFlight: 0 },
    },
    counters: { completed: 0, rejected: 0, needs_review: 0, decided: 0, dlq: 0, byExecutor: { home: 0, cloud: 0 } },
    runtime: { gpuMs: 0, cpMs: 0, homeMs: 0 },
    seen: {},
    seq: 0,
  };
}

/** The world as seen at time `now`: the reduced state with its clock moved forward. */
export function worldAt(w: WorldState, now: number): WorldState {
  return w.t === now ? w : { ...w, t: now };
}

/** Pulses, travelling signals and tickets riding the belts finish within this long after their event. */
export const MOTION_AFTER_EVENT_MS = 10_000;

/**
 * True when nothing in the scene moves with time: everything is off and the last event and
 * pulse are long enough ago that their animations have finished. Live then needs to advance
 * its clock only for the text that counts time ("Asleep for 2 h").
 */
export function isStill(w: WorldState, now: number): boolean {
  if (w.cp.state !== "stopped" || w.gpu.state !== "none" || w.vllm.state !== "absent") return false;
  if (w.home.state === "busy") return false;
  const recent = (t?: number) => t !== undefined && now - t < MOTION_AFTER_EVENT_MS;
  const p = w.pulses;
  return (
    !recent(w.lastEventTs) &&
    !recent(p.clock) &&
    !recent(p.gateway) &&
    !recent(p.lambda) &&
    !recent(p.crate) &&
    !recent(p.ledger) &&
    !recent(p.decision?.at) &&
    !recent(p.prewarmSkipped)
  );
}

/** Running time including the open interval up to `t`. */
export function runtimeAt(s: WorldState, t: number): WorldState["runtime"] {
  const gpuOpen = s.gpu.state === "running" || s.gpu.state === "terminating" || s.gpu.state === "launching";
  const cpOpen = s.cp.state !== "stopped";
  const homeOpen = s.home.state === "busy";
  return {
    gpuMs: s.runtime.gpuMs + (gpuOpen ? Math.max(0, t - s.gpu.since) : 0),
    cpMs: s.runtime.cpMs + (cpOpen ? Math.max(0, t - s.cp.since) : 0),
    homeMs: s.runtime.homeMs + (homeOpen ? Math.max(0, t - s.home.since) : 0),
  };
}
