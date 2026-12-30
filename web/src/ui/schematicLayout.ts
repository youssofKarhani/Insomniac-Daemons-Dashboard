import type { ObjectId } from "../content/components";
import type { JobLocation } from "../model/state";

/**
 * Layout of the 2D schematic. The districts match the 3D desk: the two platforms at the
 * back, queues across the middle, always-on pieces at the front left, the archive at the
 * front right, the shared state (ledger and alarm bells) along the front, and the home PC
 * off the desk at the far right. "tall" stacks the districts in the order work flows, for phones.
 */
export const BOX_W = 150;
export const BOX_H = 66;
const GAP = 12;
const PAD = 14;
const HEAD = 30;

export interface District {
  id: string;
  label: string;
  objects: ObjectId[];
  /** Platforms are drawn as raised slabs, like the desk. */
  platform?: boolean;
}

export const DISTRICTS: Record<string, District> = {
  always: { id: "always", label: "Entry and network", objects: ["clock", "gateway", "lambda", "ssm", "vpc"] },
  queues: { id: "queues", label: "Queues", objects: ["workflowQueue", "workflowDlq", "gpuQueue", "gpuDlq", "keda"] },
  cp: { id: "cp", label: "Control plane · eu-north-1a", objects: ["controlPlane", "pods", "laya", "watchdog", "autoscaler"], platform: true },
  gpu: { id: "gpu", label: "GPU · eu-north-1c", objects: ["gpuNode", "vllm", "guard", "modelVolume"], platform: true },
  archive: { id: "archive", label: "Archive", objects: ["s3"] },
  state: { id: "state", label: "State · always on", objects: ["ledger", "workflowAlarm", "gpuAlarm"] },
  home: { id: "home", label: "Home · off AWS", objects: ["homeNode", "homeLaya", "homeModel"] },
};

/** Which box shows the tickets at each job location. */
export const LOCATION_BOX: Record<JobLocation, ObjectId> = {
  arch: "gateway",
  workflow: "workflowQueue",
  worker: "pods",
  laya: "laya",
  gpuQueue: "gpuQueue",
  core: "vllm",
  crate: "s3",
  workflowDlq: "workflowDlq",
  gpuDlq: "gpuDlq",
  home: "homeNode",
  homeLaya: "homeLaya",
  homeModel: "homeModel",
};

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Layout {
  width: number;
  height: number;
  districts: (Rect & { district: District })[];
  boxes: Record<ObjectId, Rect>;
}

type Placement = { id: keyof typeof DISTRICTS; x: number; y: number; cols: number };

const WIDE: Placement[] = [
  { id: "cp", x: 0, y: 0, cols: 3 },
  { id: "gpu", x: 680, y: 0, cols: 2 },
  { id: "queues", x: 0, y: 236, cols: 5 },
  { id: "always", x: 0, y: 360, cols: 5 },
  // A wider gap left of the archive and home columns carries the belts between AWS and home.
  { id: "archive", x: 866, y: 236, cols: 1 },
  { id: "home", x: 866, y: 360, cols: 1 },
  { id: "state", x: 0, y: 484, cols: 3 },
];

/** Phones: front door, inbox, then the home PC (the usual worker), the cloud fallback, the archive; state last. */
export const TALL_ORDER: (keyof typeof DISTRICTS)[] = ["always", "queues", "home", "cp", "gpu", "archive", "state"];

function size(cols: number, count: number) {
  const rows = Math.ceil(count / cols);
  return { w: cols * BOX_W + (cols - 1) * GAP + 2 * PAD, h: HEAD + rows * BOX_H + (rows - 1) * GAP + PAD };
}

export function layout(kind: "wide" | "tall"): Layout {
  let placements: Placement[];
  if (kind === "wide") placements = WIDE;
  else {
    let y = 0;
    placements = TALL_ORDER.map((id) => {
      const p = { id, x: 0, y, cols: 2 };
      y += size(2, DISTRICTS[id].objects.length).h + 18;
      return p;
    });
  }
  const districts: Layout["districts"] = [];
  const boxes = {} as Record<ObjectId, Rect>;
  let width = 0;
  let height = 0;
  for (const p of placements) {
    const d = DISTRICTS[p.id];
    const s = size(p.cols, d.objects.length);
    districts.push({ x: p.x, y: p.y, w: s.w, h: s.h, district: d });
    d.objects.forEach((id, i) => {
      const col = i % p.cols;
      const row = Math.floor(i / p.cols);
      boxes[id] = { x: p.x + PAD + col * (BOX_W + GAP), y: p.y + HEAD + row * (BOX_H + GAP), w: BOX_W, h: BOX_H };
    });
    width = Math.max(width, p.x + s.w);
    height = Math.max(height, p.y + s.h);
  }
  return { width, height, districts, boxes };
}

/**
 * Belts and signals that cross between AWS and the home PC, drawn as right-angled paths along the
 * gutters between districts (wide layout only; on phones the stacking order tells the flow).
 */
export interface Link {
  id: string;
  kind: "belt" | "signal";
  label: string;
  d: string;
}

export function links(L: Layout): Link[] {
  const b = L.boxes;
  const wf = b.workflowQueue;
  const home = b.homeNode;
  const model = b.homeModel;
  const gq = b.gpuQueue;
  const s3 = b.s3;
  const lam = b.lambda;
  const homeDistrict = L.districts.find((d) => d.district.id === "home")!;
  const always = L.districts.find((d) => d.district.id === "always")!;
  const queues = L.districts.find((d) => d.district.id === "queues")!;
  // Gutters: below the queues row, below the always-on row, and three lanes left of the home
  // district (left to right: forward belt, wake signal, inbox belt), so only the wake signal
  // crosses a belt.
  const gutterY = (queues.y + queues.h + always.y) / 2;
  const lowY = always.y + always.h + 6;
  const lane = (i: number) => always.x + always.w + ((homeDistrict.x - always.x - always.w) * (i + 1)) / 4;
  const midX = (r: Rect) => r.x + r.w / 2;
  return [
    {
      id: "inbox-home",
      kind: "belt",
      label: "Inbox to home PC",
      d: `M ${midX(wf)} ${wf.y + wf.h} V ${gutterY - 3} H ${lane(2)} V ${home.y + home.h * 0.3} H ${home.x}`,
    },
    {
      id: "home-archive",
      kind: "belt",
      label: "Home PC to archive",
      d: `M ${home.x + home.w * 0.7} ${home.y} V ${s3.y + s3.h}`,
    },
    {
      id: "home-gpu",
      kind: "belt",
      label: "Home PC forwards big jobs to the GPU queue",
      d: `M ${model.x} ${model.y + model.h / 2} H ${lane(0)} V ${gutterY + 3} H ${midX(gq)} V ${gq.y + gq.h}`,
    },
    {
      id: "home-wake",
      kind: "signal",
      label: "Home PC calls the wake switch",
      d: `M ${home.x} ${home.y + home.h * 0.7} H ${lane(1)} V ${lowY} H ${midX(lam)} V ${lam.y + lam.h}`,
    },
  ];
}
