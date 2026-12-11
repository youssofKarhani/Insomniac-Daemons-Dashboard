import type { EventKind, DashboardEvent } from "../model/events";
import { CONFIG, SAMPLE } from "../model/timings";

/**
 * Sample traces generated from scenario specs, using timings copied from the
 * platform's config (CONFIG) and placeholder durations (SAMPLE).
 * These are SAMPLE data, labelled as such in the UI, until real runs are recorded.
 */

type Data = DashboardEvent["data"];

class Trace {
  readonly events: DashboardEvent[] = [];
  private n = 0;
  constructor(private readonly prefix: string, public t: number) {}

  /** Advance the clock by `seconds`, then emit. */
  at(seconds: number, kind: EventKind, data: Data = {}, opts: { jobId?: string; inferred?: boolean } = {}) {
    this.t += Math.round(seconds * 1000);
    this.n += 1;
    this.events.push({
      id: `${this.prefix}-${String(this.n).padStart(3, "0")}`,
      ts: this.t,
      kind,
      confidence: opts.inferred ? "inferred" : "observed",
      jobId: opts.jobId,
      data,
    });
    return this;
  }
}

// ---- reusable segments ---------------------------------------------------

/**
 * POST /jobs: the wake switch writes the job record, enqueues it, then checks the home PC's
 * heartbeat. It wakes the tower only when the PC is not online and accepting.
 */
function submitViaApi(tr: Trace, jobId: string, jobType: string, homeOnline: boolean) {
  tr.at(0, "ingress.request", { route: "/jobs", jobType }, { jobId });
  tr.at(0.08, "lambda.invoked", { action: "enqueue" });
  tr.at(0.05, "job.enqueued", { queue: "workflow", jobType }, { jobId });
  tr.at(0.05, "lambda.invoked", { action: homeOnline ? "skip_wake" : "wake" });
  if (!homeOnline) wakeControlPlane(tr, 0.05);
}

/** A heartbeat reading from the 1-minute poll. */
function beat(tr: Trace, seconds: number, online: boolean, accepting = online) {
  tr.at(seconds, "home.heartbeat", { online, accepting, nodes: online ? 1 : 0 });
}

/** Opens a run where the cloud is the fallback: the heartbeat reading is stale (the PC is off). */
function homeOffline(tr: Trace) {
  beat(tr, 0, false);
}

/** The cloud worker takes a workflow job: receive, then lease. */
function cloudTakes(tr: Trace, jobId: string) {
  tr.at(1.0, "job.dequeued", { queue: "workflow" }, { jobId });
  tr.at(0.1, "job.leased", { owner: "cloud", queue: "workflow" }, { jobId });
}

/** The home PC takes a workflow job off its long poll and leases it. */
function homeTakes(tr: Trace, jobId: string) {
  tr.at(0.6, "job.dequeued", { queue: "workflow", at: "home" }, { jobId });
  tr.at(SAMPLE.homeLeaseSeconds, "job.leased", { owner: "home", queue: "workflow" }, { jobId });
}

/** Home generation with llama3 and LAYA's check, on the PC. */
function homeGenerate(tr: Trace, jobId: string, attempt: number, loadModel: boolean) {
  tr.at(0.4 + (loadModel ? SAMPLE.homeModelLoadSeconds : 0), "job.generate", { attempt, at: "home" }, { jobId });
  tr.at(SAMPLE.homeGenerateSeconds, "laya.verify", { attempt, passed: true, probability: 0.74, at: "home" }, { jobId });
}

function wakeControlPlane(tr: Trace, delay: number) {
  tr.at(delay, "cp.state", { state: "pending" });
  tr.at(0.3, "guard.latch", { locked: false });
  tr.at(SAMPLE.cpBootSeconds, "cp.state", { state: "running" });
  tr.at(SAMPLE.podsReadySeconds, "pods.ready", { ready: true }, { inferred: true });
}

function gpuColdStart(tr: Trace, market: "on-demand" | "spot" = "on-demand") {
  tr.at(SAMPLE.kedaDetectSeconds, "keda.scale", { replicas: 1 }, { inferred: true });
  tr.at(0.5, "vllm.state", { state: "pending" }, { inferred: true });
  tr.at(SAMPLE.caReactSeconds, "asg.desired", { desired: 1, by: "cluster-autoscaler" });
  tr.at(1, "gpu.instance", { state: "launching", market });
  tr.at(SAMPLE.gpuLaunchSeconds, "gpu.instance", { state: "running", market });
  tr.at(SAMPLE.ebsAttachSeconds, "ebs.attached", { attached: true }, { inferred: true });
  tr.at(SAMPLE.nodeJoinSeconds, "node.joined", { joined: true }, { inferred: true });
  tr.at(2, "vllm.state", { state: "loading" }, { inferred: true });
  tr.at(SAMPLE.modelLoadSeconds, "vllm.state", { state: "ready" }, { inferred: true });
}

function gpuWindDown(tr: Trace, afterLastWork = 0) {
  tr.at(afterLastWork + CONFIG.kedaCooldownSeconds, "keda.scale", { replicas: 0 }, { inferred: true });
  tr.at(1, "vllm.state", { state: "absent" }, { inferred: true });
  tr.at(CONFIG.caScaleDownSeconds, "asg.desired", { desired: 0, by: "cluster-autoscaler" });
  tr.at(2, "gpu.instance", { state: "terminating" });
  tr.at(SAMPLE.gpuTerminateSeconds, "gpu.instance", { state: "terminated" });
}

function sleep(tr: Trace, quietSoFar = 0) {
  tr.at(0.5, "watchdog.idle", { idle: true }, { inferred: true });
  tr.at(Math.max(1, CONFIG.watchdogIdleSeconds - quietSoFar), "cp.state", { state: "stopping" });
  tr.at(1.2, "guard.latch", { locked: true });
  tr.at(SAMPLE.cpStopSeconds, "cp.state", { state: "stopped" });
}

/** Worker picks a workflow job, LAYA passes it, it goes to the GPU queue. */
function triageToGpu(tr: Trace, jobId: string, probability = 0.87) {
  cloudTakes(tr, jobId);
  tr.at(0.4, "laya.gate", { result: "pass", probability }, { jobId });
  tr.at(0.6, "job.enqueued", { queue: "gpu" }, { jobId });
  tr.at(1.0, "job.dequeued", { queue: "gpu" }, { jobId });
  tr.at(0.1, "job.leased", { owner: "cloud", queue: "gpu" }, { jobId });
}

function generateAndVerify(tr: Trace, jobId: string, attempt: number, passed: boolean) {
  tr.at(0.4, "job.generate", { attempt }, { jobId });
  tr.at(SAMPLE.generationSeconds, "laya.verify", { attempt, passed, probability: passed ? 0.78 : 0.22 }, { jobId });
}

function finish(tr: Trace, jobId: string, outcome: string, executedBy: "home" | "cloud" = "cloud") {
  tr.at(0.3, "s3.result", {}, { jobId });
  tr.at(0.05, "job.finished", { outcome, executedBy }, { jobId });
}

// ---- scenarios -----------------------------------------------------------

export interface Scenario {
  id: string;
  title: string;
  summary: string;
  build: (start: number) => DashboardEvent[];
}

const DAY = Date.UTC(2026, 10, 14, 9, 12, 0);

export const SCENARIOS: Scenario[] = [
  {
    id: "cold-gpu",
    title: "Cold start, GPU job",
    summary: "The home PC is off, so a CV-tailoring job wakes the control plane, passes LAYA, brings up the GPU, is verified and stored. Then everything sleeps.",
    build: (start) => {
      const tr = new Trace("cold", start);
      const j = "job-7f3a";
      homeOffline(tr);
      submitViaApi(tr, j, "tailor_cv", false);
      triageToGpu(tr, j);
      gpuColdStart(tr);
      generateAndVerify(tr, j, 1, true);
      finish(tr, j, "completed");
      gpuWindDown(tr);
      sleep(tr, CONFIG.kedaCooldownSeconds + CONFIG.caScaleDownSeconds + SAMPLE.gpuTerminateSeconds);
      return tr.events;
    },
  },
  {
    id: "laya-reject",
    title: "Rejected by LAYA",
    summary: "A job posting fails the relevance gate on CPU. The GPU never wakes.",
    build: (start) => {
      const tr = new Trace("reject", start);
      const j = "job-21c9";
      homeOffline(tr);
      submitViaApi(tr, j, "job_analysis", false);
      cloudTakes(tr, j);
      tr.at(0.4, "laya.gate", { result: "reject", probability: 0.14 }, { jobId: j });
      finish(tr, j, "rejected");
      sleep(tr);
      return tr.events;
    },
  },
  {
    id: "decision-only",
    title: "Decision-only job",
    summary: "A classification job is answered entirely by LAYA on the control plane.",
    build: (start) => {
      const tr = new Trace("decide", start);
      const j = "job-0b44";
      homeOffline(tr);
      submitViaApi(tr, j, "decision_classification", false);
      cloudTakes(tr, j);
      tr.at(0.4, "laya.gate", { result: "decision", probability: 0.91 }, { jobId: j });
      finish(tr, j, "decided");
      sleep(tr);
      return tr.events;
    },
  },
  {
    id: "needs-review",
    title: "Verification fails",
    summary: "Qwen's output fails LAYA's check, is regenerated, fails again, and is stored as needs review.",
    build: (start) => {
      const tr = new Trace("review", start);
      const j = "job-9d10";
      homeOffline(tr);
      submitViaApi(tr, j, "tailor_cover_letter", false);
      triageToGpu(tr, j, 0.81);
      gpuColdStart(tr);
      generateAndVerify(tr, j, 1, false);
      generateAndVerify(tr, j, 2, false);
      finish(tr, j, "needs_review");
      gpuWindDown(tr);
      sleep(tr, CONFIG.kedaCooldownSeconds + CONFIG.caScaleDownSeconds + SAMPLE.gpuTerminateSeconds);
      return tr.events;
    },
  },
  {
    id: "retry-dlq",
    title: "Retries, then dead-letter",
    summary: "The GPU call errors three times. Each time the message returns to the queue; the third failure moves it to the GPU dead-letter queue.",
    build: (start) => {
      const tr = new Trace("dlq", start);
      const j = "job-c2e7";
      homeOffline(tr);
      submitViaApi(tr, j, "application_reasoning", false);
      triageToGpu(tr, j, 0.76);
      gpuColdStart(tr);
      for (let i = 1; i <= CONFIG.maxReceiveCount; i += 1) {
        tr.at(0.4, "job.generate", { attempt: i }, { jobId: j });
        tr.at(6, "job.failed", { queue: "gpu", receiveCount: i }, { jobId: j });
        if (i < CONFIG.maxReceiveCount) {
          tr.at(20, "job.dequeued", { queue: "gpu" }, { jobId: j });
          tr.at(0.1, "job.leased", { owner: "cloud", queue: "gpu" }, { jobId: j });
        }
      }
      tr.at(2, "job.dlq", { queue: "gpu" }, { jobId: j });
      gpuWindDown(tr);
      sleep(tr, CONFIG.kedaCooldownSeconds + CONFIG.caScaleDownSeconds + SAMPLE.gpuTerminateSeconds);
      return tr.events;
    },
  },
  {
    id: "prewarm",
    title: "Pre-warm with no work",
    summary: "The 06:55 UTC schedule wakes the control plane. Nothing arrives, so the watchdog puts it back to sleep.",
    build: () => {
      const tr = new Trace("prewarm", Date.UTC(2026, 10, 15, 6, 55, 0));
      beat(tr, 0, false);
      tr.at(5, "ingress.prewarm", {});
      tr.at(0.2, "lambda.invoked", { action: "wake" });
      wakeControlPlane(tr, 0.1);
      sleep(tr);
      return tr.events;
    },
  },
  {
    id: "warm-pair",
    title: "Two jobs, warm GPU",
    summary: "Two jobs arrive close together. The second one lands inside the GPU cooldown and skips the cold start.",
    build: (start) => {
      const tr = new Trace("warm", start);
      const a = "job-4a01";
      const b = "job-4a02";
      homeOffline(tr);
      submitViaApi(tr, a, "tailor_cv", false);
      tr.at(3, "ingress.request", { route: "/jobs", jobType: "news_summarization" }, { jobId: b });
      tr.at(0.08, "lambda.invoked", { action: "enqueue" });
      tr.at(0.05, "job.enqueued", { queue: "workflow", jobType: "news_summarization" }, { jobId: b });
      tr.at(0.05, "lambda.invoked", { action: "wake" });
      triageToGpu(tr, a);
      tr.at(0.5, "job.dequeued", { queue: "workflow" }, { jobId: b });
      tr.at(0.1, "job.leased", { owner: "cloud", queue: "workflow" }, { jobId: b });
      tr.at(0.4, "laya.gate", { result: "pass", probability: 0.71 }, { jobId: b });
      tr.at(0.6, "job.enqueued", { queue: "gpu" }, { jobId: b });
      gpuColdStart(tr);
      generateAndVerify(tr, a, 1, true);
      finish(tr, a, "completed");
      tr.at(0.6, "job.dequeued", { queue: "gpu" }, { jobId: b });
      tr.at(0.1, "job.leased", { owner: "cloud", queue: "gpu" }, { jobId: b });
      generateAndVerify(tr, b, 1, true);
      finish(tr, b, "completed");
      gpuWindDown(tr);
      sleep(tr, CONFIG.kedaCooldownSeconds + CONFIG.caScaleDownSeconds + SAMPLE.gpuTerminateSeconds);
      return tr.events;
    },
  },
  // ---- Home PC as primary worker (platform main since 2026-12-10) ----
  {
    id: "home-handles",
    title: "Home PC handles it",
    summary: "The home PC's heartbeat is fresh, so the wake switch leaves AWS asleep. The PC leases the job, runs LAYA and llama3, and files the result. No AWS compute moves.",
    build: (start) => {
      const tr = new Trace("home", start);
      const j = "job-h001";
      beat(tr, 0, true);
      submitViaApi(tr, j, "news_summarization", true);
      homeTakes(tr, j);
      tr.at(SAMPLE.homeLayaSeconds, "laya.gate", { result: "pass", probability: 0.82, at: "home" }, { jobId: j });
      beat(tr, 3, true);
      homeGenerate(tr, j, 1, true);
      tr.at(SAMPLE.homeFinishSeconds, "s3.result", {}, { jobId: j });
      tr.at(0.05, "job.finished", { outcome: "completed", executedBy: "home" }, { jobId: j });
      beat(tr, CONFIG.heartbeatSeconds, true);
      return tr.events;
    },
  },
  {
    id: "home-forwards",
    title: "Home forwards a big job",
    summary: "The home PC leases a CV-tailoring job, but LAYA judges it needs the big model. The PC sends it to the GPU queue and calls the wake switch; the usual cold GPU path follows.",
    build: (start) => {
      const tr = new Trace("fwd", start);
      const j = "job-h002";
      beat(tr, 0, true);
      submitViaApi(tr, j, "tailor_cv", true);
      homeTakes(tr, j);
      tr.at(SAMPLE.homeLayaSeconds, "laya.gate", { result: "pass", probability: 0.88, at: "home" }, { jobId: j });
      tr.at(0.6, "job.forwarded", { reason: "laya" }, { jobId: j });
      tr.at(0.4, "lambda.invoked", { action: "wake" });
      wakeControlPlane(tr, 0.05);
      tr.at(1.0, "job.dequeued", { queue: "gpu" }, { jobId: j });
      tr.at(0.1, "job.leased", { owner: "cloud", queue: "gpu" }, { jobId: j });
      gpuColdStart(tr);
      generateAndVerify(tr, j, 1, true);
      finish(tr, j, "completed");
      gpuWindDown(tr);
      sleep(tr, CONFIG.kedaCooldownSeconds + CONFIG.caScaleDownSeconds + SAMPLE.gpuTerminateSeconds);
      return tr.events;
    },
  },
  {
    id: "home-offline",
    title: "Home PC offline",
    summary: "The home PC's heartbeat is stale, so the wake switch wakes the tower at once. The cloud worker leases the job and LAYA answers it on the tower.",
    build: (start) => {
      const tr = new Trace("off", start);
      const j = "job-h003";
      homeOffline(tr);
      submitViaApi(tr, j, "job_analysis", false);
      cloudTakes(tr, j);
      tr.at(0.4, "laya.gate", { result: "reject", probability: 0.21 }, { jobId: j });
      finish(tr, j, "rejected");
      sleep(tr);
      return tr.events;
    },
  },
  {
    id: "home-paused",
    title: "Home PC paused (gaming)",
    summary: "The PC is beating but has paused itself while a game uses its graphics card. The wake switch treats it like offline and the cloud answers the job.",
    build: (start) => {
      const tr = new Trace("pause", start);
      const j = "job-h004";
      beat(tr, 0, true);
      beat(tr, 20, true, false);
      submitViaApi(tr, j, "decision_classification", false);
      cloudTakes(tr, j);
      tr.at(0.4, "laya.gate", { result: "decision", probability: 0.9 }, { jobId: j });
      finish(tr, j, "decided");
      sleep(tr);
      return tr.events;
    },
  },
  {
    id: "alarm-rescue",
    title: "Home stalls, alarm rescues",
    summary: `The home PC leases a job, then goes silent. Its lease runs out, the job waits, and after ${CONFIG.workflowAlarmSeconds / 60} minutes (compressed here) the inbox alarm rings and wakes the tower. The cloud takes the lease and finishes the job.`,
    build: (start) => {
      const tr = new Trace("alarm", start);
      const j = "job-h005";
      beat(tr, 0, true);
      submitViaApi(tr, j, "decision_classification", true);
      homeTakes(tr, j);
      tr.at(SAMPLE.homeLayaSeconds, "laya.gate", { result: "decision", probability: 0.88, at: "home" }, { jobId: j });
      // The PC stops beating mid-job (crash, sleep, unplugged).
      beat(tr, CONFIG.heartbeatStaleSeconds, false);
      tr.at(CONFIG.workflowLeaseSeconds - CONFIG.heartbeatStaleSeconds, "job.leased", { owner: "none", queue: "workflow" }, { jobId: j, inferred: true });
      const queuedFor = (tr.t - tr.events.find((e) => e.kind === "job.enqueued")!.ts) / 1000;
      tr.at(CONFIG.workflowAlarmSeconds - queuedFor, "alarm.state", { queue: "workflow", state: "ALARM" });
      tr.at(0.05, "lambda.invoked", { action: "alarm_wake" });
      wakeControlPlane(tr, 0.05);
      tr.at(1.0, "job.dequeued", { queue: "workflow" }, { jobId: j });
      tr.at(0.1, "job.leased", { owner: "cloud", queue: "workflow" }, { jobId: j });
      tr.at(0.4, "laya.gate", { result: "decision", probability: 0.9 }, { jobId: j });
      finish(tr, j, "decided");
      tr.at(CONFIG.alarmPeriodSeconds, "alarm.state", { queue: "workflow", state: "OK" });
      sleep(tr, CONFIG.alarmPeriodSeconds);
      return tr.events;
    },
  },
  {
    id: "prewarm-skipped",
    title: "Pre-warm skipped",
    summary: "06:55 UTC: the morning schedule taps the wake switch, which sees the home PC online and does nothing. Nothing wakes.",
    build: () => {
      const tr = new Trace("skip", Date.UTC(2026, 11, 11, 6, 54, 40));
      beat(tr, 0, true);
      tr.at(20, "ingress.prewarm", {});
      tr.at(0.2, "lambda.invoked", { action: "skip_wake" });
      beat(tr, 10, true);
      return tr.events;
    },
  },
  {
    id: "retries-queued",
    title: "Retries stay queued",
    summary: "The home PC's model call fails twice: each time the job goes back to the inbox, still queued (attempt 1/3, then 2/3). Only the third failure sends it to the dead-letter bin.",
    build: (start) => {
      const tr = new Trace("retry", start);
      const j = "job-h007";
      beat(tr, 0, true);
      submitViaApi(tr, j, "general_inference", true);
      for (let i = 1; i <= CONFIG.maxReceiveCount; i += 1) {
        homeTakes(tr, j);
        tr.at(SAMPLE.homeLayaSeconds, "laya.gate", { result: "pass", probability: 0.7, at: "home" }, { jobId: j });
        tr.at(0.4 + (i === 1 ? SAMPLE.homeModelLoadSeconds : 0), "job.generate", { attempt: i, at: "home" }, { jobId: j });
        tr.at(8, "job.failed", { queue: "workflow", receiveCount: i }, { jobId: j });
        // The message reappears once its visibility timeout runs out.
        if (i < CONFIG.maxReceiveCount) tr.at(CONFIG.workflowLeaseSeconds - 10, "home.heartbeat", { online: true, accepting: true, nodes: 1 });
      }
      tr.at(CONFIG.workflowLeaseSeconds, "job.dlq", { queue: "workflow" }, { jobId: j });
      return tr.events;
    },
  },
];

export function buildScenario(id: string): DashboardEvent[] {
  const sc = SCENARIOS.find((s) => s.id === id) ?? SCENARIOS[0];
  return sc.build(DAY);
}
