import { bool, num, str, type DashboardEvent } from "../model/events";

const JOB_TYPES: Record<string, string> = {
  tailor_cv: "CV tailoring",
  tailor_cover_letter: "cover letter",
  job_analysis: "job posting analysis",
  application_reasoning: "application answer",
  news_summarization: "news briefing",
  decision_classification: "classification",
  general_inference: "general",
};

export function jobLabel(type: string): string {
  return JOB_TYPES[type] ?? type.replace(/_/g, " ");
}

/** One plain-language sentence per event, for captions and the event log. */
export function caption(e: DashboardEvent): string {
  switch (e.kind) {
    case "ingress.request":
      return `A ${jobLabel(str(e, "jobType", "new"))} job arrives at the front door.`;
    case "ingress.prewarm":
      return "06:55 UTC: the morning schedule fires.";
    case "ingress.read":
      return str(e, "route") === "result" ? "A client collects a result, read from the ledger without waking anything." : "A client checks a job's status in the ledger.";
    case "lambda.invoked": {
      const a = str(e, "action");
      if (a === "wake") return "The wake switch flips.";
      if (a === "skip_wake") return "The home PC is online: the wake switch leaves the tower asleep.";
      if (a === "alarm_wake") return "The alarm bell rings: the wake switch flips.";
      return "The wake switch files the job in the inbox.";
    }
    case "job.enqueued":
      return str(e, "queue") === "gpu" ? "The job moves to the GPU queue." : "The job waits in the inbox.";
    case "cp.state": {
      const s = str(e, "state");
      if (s === "pending") return "The control tower is switched on.";
      if (s === "running") return "The control tower is up.";
      if (s === "stopping") return "30 quiet minutes: the tower shuts down.";
      return "The tower is off. Compute cost is back to zero.";
    }
    case "pods.ready":
      return "Platform services are ready on the tower.";
    case "job.dequeued":
      if (str(e, "at") === "home") return "The home PC takes the job from the inbox.";
      return str(e, "queue") === "gpu" ? "The worker holds the job while the GPU gets ready." : "The worker takes the job from the inbox.";
    case "job.leased": {
      const o = str(e, "owner");
      if (o === "home") return "The home PC clips its lease tag on the job.";
      if (o === "cloud") return "The cloud worker clips its lease tag on the job.";
      return "The lease tag comes off the job.";
    }
    case "job.forwarded": {
      const why: Record<string, string> = { alias: " (it asks for the coding model)", context: " (too long for the PC's model)", laya: " (LAYA judged it needs the big model)" };
      return `Too big for the home PC${why[str(e, "reason")] ?? ""}: it goes to the GPU queue.`;
    }
    case "laya.gate": {
      const r = str(e, "result");
      const home = str(e, "at") === "home";
      // Live telemetry carries no score (it lives only in the job's private output).
      const p = typeof e.data.probability === "number" ? ` (relevance ${e.data.probability.toFixed(2)})` : "";
      if (r === "reject") return `LAYA rejects it${p}. The GPU never wakes.`;
      if (r === "decision") return home ? "LAYA answers this one on its own, on the home PC's CPU." : "LAYA answers this one on its own, on CPU.";
      return home ? `LAYA on the home PC lets it through${p}.` : `LAYA lets it through${p}.`;
    }
    case "keda.scale":
      return num(e, "replicas") > 0 ? "Work in the GPU queue: KEDA asks for a model server." : "Two quiet minutes: KEDA releases the model server.";
    case "vllm.state": {
      const s = str(e, "state");
      if (s === "pending") return "The model server is waiting for a GPU machine.";
      if (s === "loading") return "The model is loading from the drive.";
      if (s === "ready") return "The model is ready.";
      return "The model server is gone.";
    }
    case "asg.desired":
      return num(e, "desired") > 0 ? "The autoscaler orders one GPU machine." : "The autoscaler sends the GPU machine away.";
    case "gpu.instance": {
      const s = str(e, "state");
      const market = str(e, "market") === "spot" ? "Spot" : "On-Demand";
      if (s === "launching") return `A GPU machine (${market}) is launching.`;
      if (s === "running") return "The GPU machine is running. Billing has started.";
      if (s === "terminating") return "The GPU machine is shutting down.";
      if (s === "launch_failed") return "No GPU capacity available. The job keeps waiting.";
      return "The GPU machine is gone. GPU billing stops.";
    }
    case "ebs.attached":
      return "The model drive is attached.";
    case "node.joined":
      return "The GPU machine joins the cluster.";
    case "job.generate":
      if (str(e, "at") === "home") return num(e, "attempt") > 1 ? `llama3 writes again on the home PC (attempt ${num(e, "attempt")}).` : "llama3 writes the answer on the home PC.";
      return num(e, "attempt") > 1 ? `Qwen writes again (attempt ${num(e, "attempt")}).` : "Qwen writes the answer.";
    case "laya.verify":
      return bool(e, "passed") ? "LAYA checks the answer: it passes." : "LAYA checks the answer: it fails.";
    case "job.failed":
      return `The attempt failed; the job goes back to its queue (${num(e, "receiveCount")} of 3).`;
    case "job.dlq":
      return "Third failure: the job moves to the dead-letter bin.";
    case "job.finished": {
      const o = str(e, "outcome");
      if (str(e, "executedBy") === "home" && (o === "completed" || o === "")) return "The home PC stores the result in the archive. No AWS compute was used.";
      if (o === "needs_review") return "Stored, marked for human review.";
      if (o === "rejected") return "Rejection stored in the archive.";
      if (o === "decided") return "Decision stored. No GPU was used.";
      return "Result stored in the archive.";
    }
    case "s3.result":
      return "A result is written to the archive.";
    case "spot.warning":
      return "AWS will reclaim the Spot machine in 2 minutes.";
    case "watchdog.idle":
      return bool(e, "idle") ? "Nothing to do. The idle timer starts." : "Activity: the idle timer resets.";
    case "guard.latch":
      return bool(e, "locked") ? "The stop guard locks GPU launches." : "GPU launches are allowed again.";
    case "ssm.session":
      return bool(e, "open") ? "An operator session opens." : "The operator session closes.";
    case "queue.depth": {
      const names: Record<string, string> = { workflow: "inbox", gpu: "GPU queue", workflowDlq: "inbox dead-letter bin", gpuDlq: "GPU dead-letter bin" };
      const total = num(e, "visible") + num(e, "inFlight");
      const where = names[str(e, "queue")] ?? "queue";
      if (total === 0) return `The ${where} is empty.`;
      return `${total} message${total === 1 ? "" : "s"} in the ${where}${num(e, "inFlight") ? `, ${num(e, "inFlight")} being worked on` : ""}.`;
    }
    case "home.heartbeat":
      if (!bool(e, "online")) return "The home PC's heartbeat has gone quiet: AWS takes new jobs.";
      if (!bool(e, "accepting")) return "The home PC is paused (busy with something else): AWS takes new jobs.";
      return "The home PC's heartbeat is fresh: it takes new jobs.";
    case "alarm.state": {
      const q = str(e, "queue") === "gpu" ? "GPU queue" : "inbox";
      const st = str(e, "state");
      if (st === "ALARM") return `The ${q} alarm rings: a message has waited too long.`;
      if (st === "OK") return `The ${q} alarm is quiet.`;
      return `The ${q} alarm has no data yet.`;
    }
  }
}
