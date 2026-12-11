/**
 * Teardown assemblies: what an object is made of, where each part sits when assembled and where
 * it flies to when the object is taken apart. Facts come from docs/teardown-parts.md (platform
 * code and AWS documentation). Public-safe: names, roles and numbers only, never identifiers,
 * ports, network ranges or URLs.
 *
 * Coordinates are in teardown units, y up, the object standing on the floor at the origin.
 */
import type { WorldState } from "../model/state";
import type { ObjectId } from "./components";
import { CONFIG } from "../model/timings";

export type V3 = [number, number, number];

/** How the dashboard knows a part's state. Drawn solid, dashed (inferred) or dotted (not observed). */
export type Live = "observed" | "inferred" | "exporter" | "static";

export type Shape =
  | { kind: "box"; size: V3 }
  | { kind: "cyl"; r: number; h: number }
  | { kind: "ring"; r: number; tube: number }
  | { kind: "ball"; r: number };

export type Tone = "shell" | "board" | "chip" | "module" | "store" | "glass";

export interface PartDef {
  id: string;
  name: string;
  /** One short line under the name: the key numbers. */
  spec: string;
  group: string;
  shape: Shape;
  /** Assembled position. */
  at: V3;
  /** Exploded position. */
  out: V3;
  rot?: V3;
  tone: Tone;
  live: Live;
  /** 0..1: how hard the part is working now. Drives the accent glow. */
  active?: (w: WorldState) => number;
  /** Labelled whenever labels are on; other parts are labelled when their group is isolated. */
  key?: boolean;
  /** Longer explanation for the part card. */
  detail?: string[];
}

export type StatusTone = "on" | "off" | "starting" | "inferred" | "exporter" | "static";

export interface GroupDef {
  id: string;
  name: string;
  spec: string;
  status: (w: WorldState) => { text: string; tone: StatusTone };
}

export interface Readout {
  label: string;
  value: string;
  tone?: StatusTone;
}

export interface Assembly {
  id: ObjectId;
  code: string;
  title: string;
  subtitle: string;
  /** Groups in teardown order: the first comes off first. */
  groups: GroupDef[];
  parts: PartDef[];
  status: (w: WorldState) => { text: string; tone: StatusTone };
  readouts: (w: WorldState) => Readout[];
  /** Camera distance multiplier for the exploded view. */
  frame: number;
}

const cpRunning = (w: WorldState) => (w.cp.state === "running" ? 1 : w.cp.state === "pending" || w.cp.state === "stopping" ? 0.5 : 0);
const podsUp = (w: WorldState) => (w.cp.state === "running" && w.cp.podsReady ? 1 : 0);
const gpuUp = (w: WorldState) => (w.gpu.state === "running" ? 1 : w.gpu.state === "launching" || w.gpu.state === "terminating" ? 0.5 : 0);
const vllmLevel = (w: WorldState) => ({ absent: 0, pending: 0.25, loading: 0.6, ready: 1 })[w.vllm.state];
const jobsAt = (w: WorldState, ...locs: string[]) =>
  Object.values(w.jobs).filter((j) => j.step !== "done" && locs.includes(j.location)).length;
const busy = (n: number) => (n > 0 ? 1 : 0);

const cpStatus = (w: WorldState): { text: string; tone: StatusTone } => {
  switch (w.cp.state) {
    case "running":
      return { text: "Running", tone: "on" };
    case "pending":
      return { text: "Booting", tone: "starting" };
    case "stopping":
      return { text: "Stopping", tone: "starting" };
    default:
      return { text: "Asleep", tone: "off" };
  }
};
const podsStatus = (w: WorldState): { text: string; tone: StatusTone } =>
  podsUp(w) ? { text: "Ready (inferred)", tone: "inferred" } : { text: "Not running", tone: "off" };
const gpuStatus = (w: WorldState): { text: string; tone: StatusTone } => {
  switch (w.gpu.state) {
    case "running":
      return { text: "Running", tone: "on" };
    case "launching":
      return { text: "Launching", tone: "starting" };
    case "terminating":
      return { text: "Handing back", tone: "starting" };
    case "launch_failed":
      return { text: "Launch failed", tone: "off" };
    default:
      return { text: "None", tone: "off" };
  }
};
const exporter = () => ({ text: "Needs exporter", tone: "exporter" as const });

const depth = (w: WorldState, q: "workflow" | "gpu") => {
  const d = w.queueDepth[q];
  return `${d.visible} waiting · ${d.inFlight} in flight`;
};

// ---- Control tower -----------------------------------------------------------------------

const tower: Assembly = {
  id: "controlPlane",
  code: "CP-1",
  title: "Control tower",
  subtitle: "Amazon EC2 t3.medium · K3s single node",
  frame: 1,
  status: cpStatus,
  readouts: (w) => [
    { label: "Instance", value: cpStatus(w).text, tone: cpStatus(w).tone },
    { label: "Platform services", value: podsStatus(w).text, tone: podsStatus(w).tone },
    { label: "Inbox", value: depth(w, "workflow") },
    { label: "GPU queue", value: depth(w, "gpu") },
    { label: "Jobs on the worker", value: String(jobsAt(w, "worker", "laya")) },
    { label: "GPU group", value: w.asg.desired === 1 ? "1 requested" : "0" },
  ],
  groups: [
    { id: "shell", name: "Shell", spec: "Instance housing · status window", status: cpStatus },
    { id: "hardware", name: "Hardware", spec: "2 vCPU · 4 GiB · 30 GB gp3", status: cpStatus },
    { id: "host", name: "Host services", spec: "systemd units outside Kubernetes", status: cpStatus },
    { id: "k3s", name: "K3s node", spec: "Kubernetes, ledger client, scalers", status: cpStatus },
    { id: "pods", name: "Platform pods", spec: "Orchestrator · worker · LiteLLM · LAYA", status: podsStatus },
  ],
  parts: [
    // Shell: comes off first, panels fly straight out.
    { id: "shell-front", name: "Front panel", spec: "Status window shows the boot", group: "shell", tone: "shell", live: "observed",
      shape: { kind: "box", size: [2, 3, 0.08] }, at: [0, 1.5, 0.96], out: [0, 1.5, 3.4] },
    { id: "status-window", name: "Status window", spec: "Lit while the instance runs", group: "shell", tone: "glass", live: "observed",
      shape: { kind: "box", size: [1.1, 0.6, 0.04] }, at: [0, 2.2, 1.02], out: [0, 2.2, 3.46], active: cpRunning },
    { id: "shell-back", name: "Back panel", spec: "", group: "shell", tone: "shell", live: "static",
      shape: { kind: "box", size: [2, 3, 0.08] }, at: [0, 1.5, -0.96], out: [0, 1.5, -3.4] },
    { id: "shell-left", name: "Side panel", spec: "", group: "shell", tone: "shell", live: "static",
      shape: { kind: "box", size: [0.08, 3, 1.84] }, at: [-0.96, 1.5, 0], out: [-3.6, 1.5, 0] },
    { id: "shell-right", name: "Side panel", spec: "", group: "shell", tone: "shell", live: "static",
      shape: { kind: "box", size: [0.08, 3, 1.84] }, at: [0.96, 1.5, 0], out: [3.6, 1.5, 0] },
    { id: "roof", name: "Roof hatch", spec: "Opens when the pods start", group: "shell", tone: "shell", live: "inferred",
      shape: { kind: "box", size: [2, 0.08, 2] }, at: [0, 3.04, 0], out: [0, 6.3, 0] },

    // Hardware: the bottom layer, stays low and spreads out.
    { id: "base", name: "Chassis base", spec: "", group: "hardware", tone: "board", live: "static",
      shape: { kind: "box", size: [2.1, 0.12, 2.1] }, at: [0, 0.06, 0], out: [0, 0.06, 0] },
    { id: "mainboard", name: "Mainboard", spec: "", group: "hardware", tone: "board", live: "static",
      shape: { kind: "box", size: [1.7, 0.05, 1.7] }, at: [0, 0.2, 0], out: [0, 0.32, 0] },
    { id: "cpu", name: "vCPU ×2", spec: "Intel Xeon · up to 3.1 GHz · burstable", group: "hardware", tone: "chip", live: "observed", key: true,
      shape: { kind: "box", size: [0.42, 0.08, 0.42] }, at: [-0.4, 0.27, -0.3], out: [-0.9, 1.0, -0.6], active: cpRunning,
      detail: ["Earns 24 CPU credits an hour and can burst above its baseline.", "Runs everything on the tower: Kubernetes, the pods and the host services."] },
    { id: "memory-a", name: "Memory 4 GiB", spec: "Plus a 2 GB swapfile", group: "hardware", tone: "chip", live: "static", key: true,
      shape: { kind: "box", size: [0.08, 0.3, 1.0] }, at: [0.25, 0.37, 0], out: [0.6, 1.05, 0],
      detail: ["4 GiB of memory; the boot script adds a 2 GB swapfile so a memory spike doesn't kill a pod."] },
    { id: "memory-b", name: "Memory", spec: "", group: "hardware", tone: "chip", live: "static",
      shape: { kind: "box", size: [0.08, 0.3, 1.0] }, at: [0.4, 0.37, 0], out: [0.85, 1.05, 0] },
    { id: "root-disk", name: "Root disk", spec: "30 GB gp3 · OS, images, LAYA cache", group: "hardware", tone: "store", live: "static", key: true,
      shape: { kind: "box", size: [0.6, 0.14, 0.4] }, at: [-0.4, 0.3, 0.45], out: [-1.6, 0.6, 1.5],
      detail: ["Kept when the tower stops (stopped, not terminated), so it boots in about a minute with its data intact.", "Holds the LAYA model files. Job state no longer lives here: since the home PC became the main worker, it is in the DynamoDB ledger."] },
    { id: "nitro", name: "Nitro card", spec: "Hypervisor, EBS and network offload", group: "hardware", tone: "board", live: "static", key: true,
      shape: { kind: "box", size: [0.06, 0.4, 0.6] }, at: [0.75, 0.45, -0.5], out: [1.9, 0.75, -1.3],
      detail: ["T3 instances run on the AWS Nitro System: dedicated hardware plus a lightweight hypervisor."] },

    // Host services: systemd, outside Kubernetes.
    { id: "host-plate", name: "Host OS", spec: "Ubuntu 24.04", group: "host", tone: "board", live: "static",
      shape: { kind: "box", size: [1.8, 0.05, 1.8] }, at: [0, 1.0, 0], out: [0, 1.95, 0] },
    { id: "idle-timer", name: "Idle timer", spec: "Checks every 5 min · off after 30 quiet min", group: "host", tone: "module", live: "inferred", key: true,
      shape: { kind: "cyl", r: 0.28, h: 0.1 }, at: [-0.5, 1.1, 0.3], out: [-1.3, 2.1, 0.9],
      active: (w) => (w.cp.state === "running" && w.watchdogIdleSince !== undefined ? 1 : 0),
      detail: [
        "All must be quiet: no waiting inbox messages, the GPU queue empty, no active cloud leases and no pending outbox in the ledger, the orchestrator idle, the GPU group at zero.",
        "Inbox messages in flight do not count: with the shared ledger, one held without a cloud lease is the home PC working, which must not keep the tower awake.",
        "After 30 quiet minutes it sets the GPU group to 0 and powers the tower off.",
      ] },
    { id: "shutdown-hook", name: "Shutdown hook", spec: "GPU group to 0 on stop · 45 s budget", group: "host", tone: "module", live: "observed", key: true,
      shape: { kind: "box", size: [0.35, 0.25, 0.25] }, at: [0.1, 1.15, 0.4], out: [0.3, 2.15, 1.3],
      detail: ["On boot it lets the GPU group launch again; on shutdown it sets the group to 0 and suspends launches.", "A second layer behind the stop guard on the cradle."] },
    { id: "ssm-agent", name: "SSM agent", spec: "Operator access · no SSH, no open ports", group: "host", tone: "module", live: "exporter",
      shape: { kind: "box", size: [0.3, 0.2, 0.3] }, at: [0.55, 1.13, -0.3], out: [1.5, 2.1, -0.8] },

    // K3s node.
    { id: "k3s-plate", name: "K3s server", spec: "Single node · SQLite datastore", group: "k3s", tone: "board", live: "inferred", key: true,
      shape: { kind: "box", size: [1.8, 0.06, 1.8] }, at: [0, 1.6, 0], out: [0, 3.35, 0], active: podsUp,
      detail: ["A one-node Kubernetes cluster. Its built-ins are CoreDNS, the Flannel pod network and containerd; the Traefik ingress is turned off."] },
    { id: "coredns", name: "CoreDNS", spec: "Names inside the cluster", group: "k3s", tone: "module", live: "inferred",
      shape: { kind: "box", size: [0.35, 0.2, 0.35] }, at: [-0.55, 1.75, -0.5], out: [-1.2, 3.55, -1.0], active: podsUp },
    { id: "flannel", name: "Flannel", spec: "Pod network across both nodes", group: "k3s", tone: "module", live: "inferred",
      shape: { kind: "box", size: [0.35, 0.2, 0.35] }, at: [0, 1.75, -0.5], out: [0, 3.55, -1.25], active: podsUp },
    { id: "containerd", name: "containerd", spec: "Runs the container images", group: "k3s", tone: "module", live: "inferred",
      shape: { kind: "box", size: [0.35, 0.2, 0.35] }, at: [0.55, 1.75, -0.5], out: [1.2, 3.55, -1.0], active: podsUp },
    { id: "store-jobs", name: "Ledger client", spec: "Jobs and leases in DynamoDB", group: "k3s", tone: "store", live: "exporter", key: true,
      shape: { kind: "cyl", r: 0.25, h: 0.13 }, at: [-0.45, 1.72, 0.35], out: [-1.5, 3.5, 1.0],
      active: (w) => busy(jobsAt(w, "worker", "laya", "core")),
      detail: [
        "The orchestrator and the worker read and write the shared ledger (DynamoDB), the same one the home PC and the wake switch use; the old SQLite file is no longer the record.",
        "A job is leased while a loop works on it (120 s on the CPU loop, 180 s on the GPU loop, renewed every 30 s). A job leased by the home PC is set aside, not retried.",
      ] },
    { id: "store-steps", name: "Step cards", spec: "One ledger item per step attempt", group: "k3s", tone: "store", live: "exporter",
      shape: { kind: "cyl", r: 0.25, h: 0.13 }, at: [-0.45, 1.87, 0.35], out: [-1.5, 3.8, 1.0] },
    { id: "store-outbox", name: "Outbox", spec: "PENDING → DISPATCHED to the GPU queue", group: "k3s", tone: "store", live: "exporter",
      shape: { kind: "cyl", r: 0.25, h: 0.13 }, at: [-0.45, 2.02, 0.35], out: [-1.5, 4.1, 1.0],
      detail: ["Written before a job is sent to the GPU queue, so a crash between the two can be replayed when the worker restarts."] },
    { id: "autoscaler", name: "Cluster Autoscaler", spec: "GPU group 0–1 · removes it after 2 min", group: "k3s", tone: "module", live: "observed", key: true,
      shape: { kind: "box", size: [0.3, 0.3, 0.3] }, at: [0.45, 1.85, 0.4], out: [1.5, 3.65, 1.0], active: (w) => w.asg.desired,
      detail: ["Sees the model server waiting with nowhere to run and sets the GPU group to 1.", "Can scale from zero because the group carries a template: 4 CPU, 16 GiB, 1 GPU."] },
    { id: "keda", name: "KEDA", spec: "Polls the GPU queue every 15 s · cooldown 120 s", group: "k3s", tone: "module", live: "exporter", key: true,
      shape: { kind: "box", size: [0.2, 0.35, 0.2] }, at: [0.05, 1.85, 0.45], out: [0.3, 3.7, 1.6], active: (w) => w.keda.replicas,
      detail: ["Asks for one model server as soon as one message waits (in-flight messages count too), and for none after two quiet minutes."] },

    // Pods: the top layer.
    { id: "pod-plate", name: "Infra namespace", spec: "", group: "pods", tone: "board", live: "inferred",
      shape: { kind: "box", size: [1.8, 0.05, 1.8] }, at: [0, 2.35, 0], out: [0, 4.85, 0], active: podsUp },
    { id: "orchestrator", name: "Orchestrator", spec: "FastAPI · job intake and status", group: "pods", tone: "module", live: "inferred", key: true,
      shape: { kind: "box", size: [0.45, 0.42, 0.5] }, at: [-0.6, 2.6, -0.35], out: [-1.7, 5.15, -0.7], active: podsUp,
      detail: ["Checks for a repeated request, records the job, stores the payload, then queues it.", "Reports queue depths and whether the model gateway is cold, starting or ready."] },
    { id: "worker", name: "AI worker", spec: "Two loops side by side", group: "pods", tone: "module", live: "inferred", key: true,
      shape: { kind: "box", size: [0.5, 0.42, 0.5] }, at: [0, 2.6, -0.35], out: [0, 5.15, -1.0], active: (w) => Math.max(podsUp(w) * 0.4, busy(jobsAt(w, "worker", "laya", "core"))),
      detail: [
        "Long-polls each queue (20 s), takes one message at a time, leases the job in the ledger, and extends its hold every 30 s while it waits on the model.",
        "Deletes a message only after the result is saved, so a crash never loses a job. A failure before the third receive leaves the job queued for a retry.",
      ] },
    { id: "loop-cpu", name: "CPU loop", spec: "Validate → decide → dispatch", group: "pods", tone: "glass", live: "exporter",
      shape: { kind: "ring", r: 0.12, tube: 0.025 }, at: [-0.1, 2.6, -0.35], out: [-0.45, 5.85, -1.0], active: (w) => busy(jobsAt(w, "worker", "laya")),
      detail: ["Steps: VALIDATING → DECIDING → WAITING_GPU.", "Decision-only jobs finish here on CPU; jobs scoring under 0.35 are rejected and the GPU never wakes."] },
    { id: "loop-gpu", name: "GPU loop", spec: "Generate → verify → save", group: "pods", tone: "glass", live: "exporter",
      shape: { kind: "ring", r: 0.12, tube: 0.025 }, at: [0.1, 2.6, -0.35], out: [0.45, 5.85, -1.0], active: (w) => busy(jobsAt(w, "core")),
      detail: ["Steps: GENERATING → VERIFYING, at most twice, then COMPLETED or NEEDS_REVIEW."] },
    { id: "litellm", name: "LiteLLM gateway", spec: "5 model aliases → one served model", group: "pods", tone: "module", live: "inferred", key: true,
      shape: { kind: "box", size: [0.45, 0.42, 0.5] }, at: [0.6, 2.6, -0.35], out: [1.7, 5.15, -0.7], active: podsUp,
      detail: ["fast, reasoning, coding, writing and agent all route to qwen-general on the GPU.", "Two retries, 120 s timeout per request."] },
    { id: "laya", name: "LAYA", spec: "ModernBERT on CPU · gate 0.35 · verify 0.40", group: "pods", tone: "module", live: "exporter", key: true,
      shape: { kind: "box", size: [0.5, 0.35, 0.4] }, at: [-0.3, 2.58, 0.4], out: [-0.9, 5.1, 1.1], active: (w) => busy(jobsAt(w, "laya")),
      detail: ["About 421M parameters, one forward pass, two CPU threads, around 35–50 ms per decision.", "Fails open at the gate (the job proceeds) and closed at verification (needs review)."] },
  ],
};

// ---- GPU cassette ------------------------------------------------------------------------

const cassette: Assembly = {
  id: "gpuNode",
  code: "GPU-1",
  title: "GPU cassette",
  subtitle: "EC2 Auto Scaling group · g5.xlarge · On-Demand",
  frame: 0.92,
  status: gpuStatus,
  readouts: (w) => [
    { label: "Instance", value: gpuStatus(w).text, tone: gpuStatus(w).tone },
    { label: "GPU group", value: `${w.asg.desired} of max 1` },
    { label: "Joined the cluster", value: w.gpu.joined ? "Yes" : "No" },
    { label: "Model drive", value: w.gpu.ebsAttached ? "Docked" : "Detached", tone: w.gpu.ebsAttached ? "on" : "off" },
    { label: "Model server", value: w.vllm.state === "absent" ? "Absent" : w.vllm.state[0].toUpperCase() + w.vllm.state.slice(1), tone: w.vllm.confidence === "inferred" ? "inferred" : undefined },
    { label: "GPU queue", value: depth(w, "gpu") },
  ],
  groups: [
    { id: "chassis", name: "Chassis", spec: "Sled, cover, bezel", status: gpuStatus },
    { id: "boot", name: "Boot sequence", spec: "Six steps from launch to node", status: (w) => (w.gpu.joined ? { text: "Joined", tone: "on" } : gpuStatus(w)) },
    { id: "compute", name: "Compute", spec: "A10G 24 GB · 4 vCPU · 16 GiB", status: gpuStatus },
    { id: "storage", name: "Storage", spec: "NVMe 250 GB · root 80 GB · model drive 50 GB", status: (w) => (w.gpu.ebsAttached ? { text: "Drive docked", tone: "on" } : { text: "Drive detached", tone: "off" }) },
    { id: "serving", name: "Model serving", spec: "vLLM · Qwen3-30B-A3B", status: exporter },
  ],
  parts: [
    { id: "tray", name: "Sled", spec: "", group: "chassis", tone: "board", live: "static",
      shape: { kind: "box", size: [2.4, 0.08, 1.6] }, at: [0, 0.04, 0], out: [0, 0.04, 0] },
    { id: "cover", name: "Top cover", spec: "", group: "chassis", tone: "shell", live: "static",
      shape: { kind: "box", size: [2.4, 0.06, 1.6] }, at: [0, 1.0, 0], out: [0, 4.4, 0] },
    { id: "side", name: "Side panel", spec: "", group: "chassis", tone: "shell", live: "static",
      shape: { kind: "box", size: [0.06, 0.92, 1.6] }, at: [-1.2, 0.52, 0], out: [-3.6, 0.52, 0] },
    { id: "back", name: "Back panel", spec: "", group: "chassis", tone: "shell", live: "static",
      shape: { kind: "box", size: [2.4, 0.92, 0.06] }, at: [0, 0.52, -0.8], out: [0, 0.52, -3.0] },
    { id: "bezel", name: "Front bezel", spec: "Boot lamps", group: "chassis", tone: "shell", live: "observed",
      shape: { kind: "box", size: [2.4, 0.92, 0.06] }, at: [0, 0.52, 0.8], out: [0, 0.52, 3.2] },

    ...(
      [
        ["Read metadata", "Instance identity, AWS CLI"],
        ["Attach model drive", "Finds it by tag · never creates one"],
        ["Mount it", "ext4 · formatted only if blank"],
        ["Check GPU driver", "nvidia-smi"],
        ["GPU container runtime", "NVIDIA toolkit for containerd"],
        ["Join K3s", "Tainted so only GPU work lands here"],
      ] as const
    ).map(([name, spec], i): PartDef => ({
      id: `boot-${i + 1}`,
      name: `${i + 1} · ${name}`,
      spec,
      group: "boot",
      tone: "glass",
      live: "inferred",
      shape: { kind: "box", size: [0.14, 0.1, 0.05] },
      at: [-0.95 + i * 0.18, 0.78, 0.85],
      out: [-1.9 + i * 0.62, 1.7, 3.5],
      // Lamps fill in order while the node starts; all lit once it has joined.
      active: (w) => (w.gpu.joined ? 1 : w.gpu.state === "launching" ? (i < 2 ? 1 : 0.3) : w.gpu.state === "running" ? (i < 5 ? 1 : 0.4) : 0),
      key: i === 0 || i === 5,
    })),

    { id: "gpu-board", name: "Mainboard", spec: "", group: "compute", tone: "board", live: "static",
      shape: { kind: "box", size: [2.2, 0.04, 1.4] }, at: [0, 0.12, 0], out: [0, 0.3, 0] },
    { id: "a10g", name: "NVIDIA A10G", spec: "24 GB VRAM · Tensor Cores", group: "compute", tone: "module", live: "observed", key: true,
      shape: { kind: "box", size: [1.2, 0.22, 0.9] }, at: [-0.35, 0.45, -0.1], out: [-0.7, 2.3, -0.4], active: gpuUp,
      detail: ["One GPU. The model server may use 90% of its memory; only one 30B model fits at a time."] },
    { id: "fan-a", name: "Cooling", spec: "", group: "compute", tone: "chip", live: "static",
      shape: { kind: "cyl", r: 0.17, h: 0.04 }, at: [-0.65, 0.58, -0.1], out: [-1.0, 2.75, -0.4], active: gpuUp },
    { id: "fan-b", name: "Cooling", spec: "", group: "compute", tone: "chip", live: "static",
      shape: { kind: "cyl", r: 0.17, h: 0.04 }, at: [-0.05, 0.58, -0.1], out: [-0.4, 2.75, -0.4], active: gpuUp },
    { id: "epyc", name: "vCPU ×4", spec: "AMD EPYC 7R32", group: "compute", tone: "chip", live: "observed", key: true,
      shape: { kind: "box", size: [0.4, 0.06, 0.4] }, at: [0.55, 0.18, -0.3], out: [1.0, 1.4, -0.9], active: gpuUp },
    { id: "dimm-a", name: "Memory 16 GiB", spec: "", group: "compute", tone: "chip", live: "static", key: true,
      shape: { kind: "box", size: [0.06, 0.25, 0.7] }, at: [0.85, 0.27, -0.25], out: [1.7, 1.5, -0.6] },
    { id: "dimm-b", name: "Memory", spec: "", group: "compute", tone: "chip", live: "static",
      shape: { kind: "box", size: [0.06, 0.25, 0.7] }, at: [0.98, 0.27, -0.25], out: [1.95, 1.5, -0.6] },
    { id: "device-plugin", name: "Device plugin", spec: "Tells Kubernetes the GPU exists", group: "compute", tone: "module", live: "exporter",
      shape: { kind: "box", size: [0.25, 0.15, 0.25] }, at: [-1.0, 0.2, 0.5], out: [-2.4, 1.3, 1.2] },

    { id: "nvme", name: "Local NVMe", spec: "250 GB · container images · lost on stop", group: "storage", tone: "store", live: "static", key: true,
      shape: { kind: "box", size: [0.35, 0.03, 0.12] }, at: [0.55, 0.16, 0.45], out: [1.1, 1.0, 1.4] },
    { id: "gpu-root", name: "Root disk", spec: "80 GB gp3 · deleted with the node", group: "storage", tone: "store", live: "static", key: true,
      shape: { kind: "box", size: [0.4, 0.12, 0.3] }, at: [0.95, 0.2, 0.45], out: [2.2, 0.8, 1.2] },
    { id: "drive", name: "Model drive", spec: "EBS gp3 50 GB · 3,000 IOPS · 125 MiB/s", group: "storage", tone: "store", live: "observed", key: true,
      shape: { kind: "box", size: [0.6, 0.7, 1.2] }, at: [1.55, 0.4, 0], out: [3.8, 0.5, 0], active: (w) => (w.gpu.ebsAttached ? 1 : 0),
      detail: ["Kept between GPU visits so a new machine does not download 18 GB every time.", "Lives in the second Availability Zone, which is why the GPU is pinned there."] },
    ...[0, 1, 2, 3].map((i): PartDef => ({
      id: `shard-${i + 1}`,
      name: "qwen-general",
      spec: "4 weight shards · ~18 GB · 35% of the drive",
      group: "storage",
      tone: "chip",
      live: "observed",
      shape: { kind: "box", size: [0.08, 0.4, 0.16] },
      at: [1.55, 0.4, 0.38 - i * 0.2],
      out: [3.8, 2.0, 0.6 - i * 0.28],
      active: (w) => (w.vllm.state === "loading" || w.vllm.state === "ready" ? 1 : 0),
      key: i === 0,
    })),
    { id: "coder-slot", name: "qwen-coder slot", spec: "Reserved · not served", group: "storage", tone: "glass", live: "static", key: true,
      shape: { kind: "box", size: [0.08, 0.4, 0.36] }, at: [1.55, 0.4, -0.38], out: [3.8, 2.0, -0.85],
      detail: ["The folder exists on the drive but the coder model is not served; the coding alias points at qwen-general."] },

    { id: "vllm", name: "vLLM", spec: "Qwen3-30B-A3B · AWQ 4-bit · 8,192 ctx · 4 at once", group: "serving", tone: "glass", live: "exporter", key: true,
      shape: { kind: "ball", r: 0.2 }, at: [-0.35, 0.45, -0.1], out: [-0.7, 3.7, -0.4], active: vllmLevel,
      detail: ["Scaled between 0 and 1 replicas by KEDA. Loading the model takes 60–90 s.", "A mixture-of-experts model: about 3B of its 30B parameters work on each token."] },
  ],
};


// ---- Home PC (off AWS) -----------------------------------------------------------------

const homeOn = (w: WorldState) => (w.home.state === "offline" ? 0 : 1);
const homeStatus = (w: WorldState): { text: string; tone: StatusTone } => {
  const inf = w.home.confidence === "inferred";
  switch (w.home.state) {
    case "busy":
      return { text: "Working", tone: inf ? "inferred" : "on" };
    case "online":
      return { text: "Online, accepting", tone: inf ? "inferred" : "on" };
    case "paused":
      return { text: "Paused", tone: "starting" };
    default:
      return { text: "Offline", tone: "off" };
  }
};

const homeStation: Assembly = {
  id: "homeNode",
  code: "HOME-1",
  title: "Home PC",
  subtitle: "The primary worker, off AWS: Windows 11, Intel i9, RTX 4070 8 GB",
  frame: 1.35,
  status: homeStatus,
  readouts: (w) => [
    { label: "Home PC", value: homeStatus(w).text, tone: homeStatus(w).tone },
    { label: "Jobs done at home", value: String(w.counters.byExecutor.home) },
    { label: "Inbox", value: depth(w, "workflow") },
  ],
  groups: [
    { id: "case", name: "Case", spec: "Tower, window, heartbeat light", status: homeStatus },
    { id: "cpu", name: "CPU side", spec: "i9 · LAYA triage, routing, verification", status: homeStatus },
    { id: "gpu", name: "GPU side", spec: "RTX 4070 8 GB · Ollama llama3", status: homeStatus },
    { id: "worker", name: "Home worker", spec: "Long poll, lease, heartbeat, forwarding", status: homeStatus },
  ],
  parts: [
    { id: "case-shell", name: "Case", spec: "Outbound only · no open ports", group: "case", tone: "shell", live: "static",
      shape: { kind: "box", size: [1.0, 1.7, 1.4] }, at: [0, 0.85, 0], out: [-0.4, 0.85, -3.0],
      detail: ["The PC only calls out to AWS (queue, ledger, archive, wake switch); nothing on the internet can reach in."] },
    { id: "heartbeat-led", name: "Heartbeat light", spec: "One beat every 30 s · stale after 90 s", group: "case", tone: "glass", live: "inferred", key: true,
      shape: { kind: "ball", r: 0.08 }, at: [-0.3, 1.5, 0.72], out: [-0.9, 2.6, 1.4], active: homeOn,
      detail: [
        "Every 30 s the worker writes its heartbeat card to the ledger: last seen, accepting jobs, and what it can run.",
        "The wake switch counts the PC online when it accepts jobs and its last beat is under 90 s old. The beat comes from the worker's health path, so a stuck worker stops beating.",
      ] },
    { id: "board", name: "Mainboard", spec: "", group: "cpu", tone: "board", live: "static",
      shape: { kind: "box", size: [0.9, 0.04, 1.2] }, at: [0, 0.3, 0], out: [0, 0.3, 0] },
    { id: "i9", name: "Intel i9", spec: "Runs LAYA on the CPU", group: "cpu", tone: "chip", live: "static", key: true,
      shape: { kind: "box", size: [0.3, 0.06, 0.3] }, at: [0.1, 0.36, 0.3], out: [1.1, 1.0, 0.8] },
    { id: "home-laya", name: "LAYA", spec: "Gate < 0.35 · verify ≥ 0.40 · one retry", group: "cpu", tone: "module", live: "inferred", key: true,
      shape: { kind: "box", size: [0.35, 0.25, 0.35] }, at: [0.1, 0.55, 0.3], out: [1.4, 1.7, 0.9], active: (w) => busy(jobsAt(w, "homeLaya")),
      detail: ["The same checker as in the cloud: relevance gate, decision-only answers, and verification of every answer before it is kept."] },
    { id: "routing", name: "Routing rules", spec: "coding alias · context > 8,192 · LAYA says needs_big", group: "cpu", tone: "glass", live: "inferred", key: true,
      shape: { kind: "ring", r: 0.16, tube: 0.03 }, at: [0.1, 0.8, 0.3], out: [1.6, 2.4, 1.0],
      detail: [
        "Rules run first: the coding model alias always goes to the cloud, and so do prompts over 8,192 tokens of context.",
        "Then, for most job types, LAYA answers 'can a local 8B model do this, or does it need the 30B model?'. The job is forwarded at P(needs_big) ≥ 0.6, or 0.5 for CV tailoring; job analysis and news summaries always stay local.",
        "Every job is finished or forwarded within 480 s, well inside the inbox alarm's 600 s.",
      ] },
    { id: "rtx", name: "RTX 4070", spec: "8 GB VRAM", group: "gpu", tone: "module", live: "inferred", key: true,
      shape: { kind: "box", size: [0.8, 0.18, 0.5] }, at: [0, 0.7, -0.2], out: [-1.2, 1.6, -0.8], active: (w) => busy(jobsAt(w, "homeModel")) },
    { id: "ollama", name: "Ollama · llama3", spec: "8B · unloads 5 min after the last job", group: "gpu", tone: "glass", live: "inferred", key: true,
      shape: { kind: "ball", r: 0.16 }, at: [0, 0.9, -0.2], out: [-1.4, 2.5, -0.9], active: (w) => busy(jobsAt(w, "homeModel")),
      detail: ["Writes most answers. The alias the job asked for (not the local model name) is what goes back into the result."] },
    { id: "vram-pause", name: "VRAM auto-pause", spec: "Pauses below 6,000 MiB free", group: "gpu", tone: "chip", live: "inferred",
      shape: { kind: "box", size: [0.2, 0.1, 0.2] }, at: [0.35, 0.82, -0.2], out: [-0.6, 3.0, -1.2], active: (w) => (w.home.state === "paused" ? 1 : 0),
      detail: ["When a game or render takes the graphics card, the worker finishes its job, then beats with accepting_jobs = false: the cloud takes new jobs until the card is free."] },
    { id: "long-poll", name: "Inbox long poll", spec: "20 s wait · 1 message · 120 s hold", group: "worker", tone: "module", live: "inferred", key: true,
      shape: { kind: "box", size: [0.3, 0.2, 0.3] }, at: [-0.25, 1.2, 0.2], out: [-1.6, 3.4, 0.6],
      detail: ["It reads only the inbox. It may send to the GPU queue but never reads it."] },
    { id: "lease-keepalive", name: "Lease keepalive", spec: "Lease 120 s · renewed every 30 s", group: "worker", tone: "module", live: "inferred", key: true,
      shape: { kind: "ring", r: 0.14, tube: 0.03 }, at: [0.15, 1.2, 0.2], out: [0.2, 3.6, 1.4], active: (w) => busy(jobsAt(w, "home", "homeLaya", "homeModel")),
      detail: [
        "Before any work it takes the job's lease in the ledger. Every 30 s it renews the lease and extends the message's hold.",
        "If renewal fails, another machine has the job: it stops at once, writes nothing and leaves the message.",
        "Order on success: result to S3, status to the ledger, then delete the message, then release the lease.",
      ] },
    { id: "forwarder", name: "Forwarder", spec: "GPU message · dispatch step · POST /wake", group: "worker", tone: "module", live: "observed", key: true,
      shape: { kind: "box", size: [0.3, 0.2, 0.3] }, at: [0.15, 1.45, -0.2], out: [1.6, 3.4, -0.9],
      detail: ["For a big job: mark it waiting for the GPU, send the GPU-queue message, record the dispatch step, call the wake switch with its own key, then delete the inbox message and release the lease.", "If the wake call fails, the GPU queue's alarm wakes the cloud after 300 s."] },
    { id: "iam-user", name: "Least-privilege user", spec: "No console · inbox, GPU send, inputs/outputs, ledger", group: "worker", tone: "chip", live: "static",
      shape: { kind: "box", size: [0.25, 0.08, 0.18] }, at: [-0.25, 1.45, -0.2], out: [-1.6, 4.2, -0.4],
      detail: ["A dedicated identity with an access key and no console login. It cannot list the bucket, scan or delete ledger items, or read the GPU queue."] },
  ],
};

// ---- Ledger (DynamoDB) -------------------------------------------------------------------

const ledgerAsm: Assembly = {
  id: "ledger",
  code: "DDB-1",
  title: "Ledger",
  subtitle: "Amazon DynamoDB: one table, on-demand",
  frame: 0.9,
  status: () => ({ text: "Always on", tone: "on" }),
  readouts: (w) => [
    { label: "Leases held", value: String(Object.values(w.jobs).filter((j) => j.lease && j.step !== "done").length) },
    { label: "Home PC", value: homeStatus(w).text, tone: homeStatus(w).tone },
  ],
  groups: [
    { id: "cards", name: "Five kinds of card", spec: "Job · step · idempotency · outbox · heartbeat", status: () => ({ text: "Always on", tone: "on" }) },
    { id: "rules", name: "Rules", spec: "Lease condition · TTL · index", status: () => ({ text: "Static", tone: "static" }) },
    { id: "billing", name: "Billing", spec: "On-demand", status: () => ({ text: "Static", tone: "static" }) },
  ],
  parts: [
    { id: "cabinet", name: "Table", spec: "Partition key + sort key", group: "cards", tone: "shell", live: "static",
      shape: { kind: "box", size: [1.2, 1.2, 0.9] }, at: [0, 0.6, 0], out: [0, 0.6, -1.6] },
    { id: "card-job", name: "Job record", spec: "Status, current step, lease owner and expiry", group: "cards", tone: "store", live: "inferred", key: true,
      shape: { kind: "box", size: [1.0, 0.06, 0.7] }, at: [0, 1.0, 0.05], out: [-1.6, 1.8, 0.6],
      detail: ["Written by the wake switch before the job is queued, so a client can read its status at once, even with every server asleep.", "Updated field by field, never replaced, so the lease and the owner app survive."] },
    { id: "card-step", name: "Step", spec: "One per step attempt", group: "cards", tone: "store", live: "inferred", key: true,
      shape: { kind: "box", size: [1.0, 0.06, 0.7] }, at: [0, 0.8, 0.05], out: [-0.55, 2.2, 0.6] },
    { id: "card-idem", name: "Idempotency key", spec: "Same app, same job · other app, 409", group: "cards", tone: "store", live: "static",
      shape: { kind: "box", size: [1.0, 0.06, 0.7] }, at: [0, 0.6, 0.05], out: [0.55, 2.2, 0.6] },
    { id: "card-outbox", name: "Outbox event", spec: "GPU dispatch, replayed after a crash", group: "cards", tone: "store", live: "static",
      shape: { kind: "box", size: [1.0, 0.06, 0.7] }, at: [0, 0.4, 0.05], out: [1.6, 1.8, 0.6] },
    { id: "card-heartbeat", name: "Heartbeat", spec: "One per home node · 30 s · kept 1 day", group: "cards", tone: "store", live: "inferred", key: true,
      shape: { kind: "box", size: [1.0, 0.06, 0.7] }, at: [0, 1.15, 0.05], out: [0, 2.9, 0.9], active: homeOn,
      detail: ["Last seen, accepting jobs, version and capabilities. The dashboard publishes only online, accepting and a count of nodes; never the PC's name."] },
    { id: "lease-rule", name: "Lease condition", spec: "Nobody holds it · or it expired · or it's yours", group: "rules", tone: "glass", live: "static", key: true,
      shape: { kind: "ring", r: 0.25, tube: 0.04 }, at: [0.4, 1.35, 0], out: [1.8, 3.0, -0.4],
      detail: ["A worker may claim a job only if the record exists and no one holds the lease, the holder's time has run out, or it already holds it. The same write renews it.", "Workflow work holds it 120 s, GPU work 180 s, renewed every 30 s. Owners start with 'home-' or 'cloud-'."] },
    { id: "ttl", name: "Expiry", spec: "Cards expire after 30 days", group: "rules", tone: "chip", live: "static", key: true,
      shape: { kind: "box", size: [0.2, 0.2, 0.2] }, at: [-0.4, 1.35, 0], out: [-1.8, 3.0, -0.4] },
    { id: "gsi1", name: "Recent-jobs index", spec: "Newest first · counts cloud leases", group: "rules", tone: "chip", live: "static",
      shape: { kind: "box", size: [0.2, 0.2, 0.2] }, at: [0, 1.35, -0.3], out: [0, 3.5, -1.2],
      detail: ["One index lists recent jobs. The idle timer counts active cloud leases with it; the dashboard plans to read it once a minute, named fields only."] },
    { id: "on-demand", name: "On-demand billing", spec: "Pay per read and write · no idle charge", group: "billing", tone: "chip", live: "static", key: true,
      shape: { kind: "box", size: [0.3, 0.1, 0.3] }, at: [0, 0.05, 0.6], out: [0, 0.3, 2.0],
      detail: ["No capacity to pay for while nothing happens, beyond a little storage. No point-in-time backups and an AWS-owned key keep it at cents a month."] },
  ],
};

// ---- Queue-age alarm bells ---------------------------------------------------------------

function bell(id: "workflowAlarm" | "gpuAlarm", queue: "workflow" | "gpu", seconds: number): Assembly {
  const st = (w: WorldState): { text: string; tone: StatusTone } => {
    const a = w.alarms[queue];
    if (a.state === "ALARM") return { text: "Ringing", tone: "on" };
    if (a.state === "INSUFFICIENT_DATA") return { text: "No data", tone: "off" };
    return { text: "OK", tone: a.confidence === "inferred" ? "inferred" : "static" };
  };
  const label = queue === "workflow" ? "inbox" : "GPU queue";
  return {
    id,
    code: queue === "workflow" ? "ALM-1" : "ALM-2",
    title: queue === "workflow" ? "Inbox alarm bell" : "GPU tray alarm bell",
    subtitle: "Amazon CloudWatch alarm on queue age",
    frame: 0.7,
    status: st,
    readouts: (w) => [
      { label: "Alarm", value: st(w).text, tone: st(w).tone },
      { label: "Queue", value: depth(w, queue) },
    ],
    groups: [
      { id: "metric", name: "Metric", spec: "Age of the oldest message", status: st },
      { id: "threshold", name: "Threshold", spec: `≥ ${seconds} s for one minute`, status: st },
      { id: "action", name: "Action", spec: "Invokes the wake switch directly", status: st },
    ],
    parts: [
      { id: "post", name: "Post", spec: "", group: "metric", tone: "shell", live: "static",
        shape: { kind: "box", size: [0.1, 1.0, 0.1] }, at: [0, 0.5, 0], out: [0, 0.5, -1.0] },
      { id: "metric", name: "ApproximateAgeOfOldestMessage", spec: `The ${label}'s oldest message · maximum per minute`, group: "metric", tone: "glass", live: "inferred", key: true,
        shape: { kind: "box", size: [0.1, 0.7, 0.1] }, at: [0.2, 0.5, 0], out: [1.2, 1.2, 0.4],
        detail: ["SQS keeps a message's age across receives, so a job the home PC dropped keeps ageing.", "The dashboard's gauge is inferred from the oldest ticket; the real metric is not polled."] },
      { id: "threshold", name: "Threshold", spec: `${seconds} s · 60 s period · 1 period · missing data is fine`, group: "threshold", tone: "chip", live: "static", key: true,
        shape: { kind: "ring", r: 0.2, tube: 0.04 }, at: [0, 1.05, 0], out: [-1.2, 1.8, 0.3],
        detail: [queue === "workflow"
          ? "Ten minutes: longer than the home PC's 480 s budget, so it rings only when the PC has really stopped."
          : "Five minutes: catches a forwarded job whose wake call failed."] },
      { id: "bell", name: "Bell", spec: "Alarm action → wake Lambda, no SNS", group: "action", tone: "module", live: "observed", key: true,
        shape: { kind: "ball", r: 0.2 }, at: [0, 1.25, 0], out: [0, 2.6, 0.6], active: (w) => (w.alarms[queue].state === "ALARM" ? 1 : 0),
        detail: ["On ALARM the alarm invokes the wake Lambda itself, which wakes the tower whatever the heartbeat says: a healthy PC would not have let the message age this far.", "Actions fire on state changes only; waking is idempotent."] },
    ],
  };
}

export const ASSEMBLIES: Partial<Record<ObjectId, Assembly>> = {
  controlPlane: tower,
  gpuNode: cassette,
  homeNode: homeStation,
  ledger: ledgerAsm,
  workflowAlarm: bell("workflowAlarm", "workflow", CONFIG.workflowAlarmSeconds),
  gpuAlarm: bell("gpuAlarm", "gpu", CONFIG.gpuAlarmSeconds),
};

export const LIVE_LABEL: Record<Live, string> = {
  observed: "Observed",
  inferred: "Inferred",
  exporter: "Not observed",
  static: "Static",
};
