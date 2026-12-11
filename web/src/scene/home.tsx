import { Html } from "@react-three/drei";
import { useFrame } from "@react-three/fiber";
import { useRef } from "react";
import * as THREE from "three";
import { oldestAgeMs, type AlarmQueue, type JobLocation, type WorldState } from "../model/state";
import { CONFIG } from "../model/timings";
import { Block, Bolt, C, Lamp, Pickable, RM, W, approach, clamp01, flash, type Num } from "./kit";
import { HOME_MAT, POS } from "./layout";
import { restingAt } from "./ticketPath";

/**
 * The home PC (off AWS), the ledger (DynamoDB) and the two queue-age alarm bells.
 * Built from the same kit as the rest of the desk; everything moves only from world state.
 */

const homeOn = (w: WorldState) => w.home.state !== "offline";
const jobResting = (w: WorldState, loc: JobLocation) =>
  Object.values(w.jobs).some((j) => j.step !== "done" && (RM() ? j.location === loc : restingAt(j, w.t) === loc));

/** Breathing for inferred state, as elsewhere on the desk. */
const breathe = (t: number, inferred: boolean) => (inferred ? 0.75 + 0.25 * Math.sin(t / 380) : 1);

/** A short floating note next to an object, shown while `text()` returns a string. */
function Chip({ position, text, tone = "plain" }: { position: [number, number, number]; text: () => string | null; tone?: "plain" | "home" | "warn" | "fail" }) {
  const el = useRef<HTMLDivElement>(null);
  useFrame(() => {
    const s = text();
    const d = el.current;
    if (!d) return;
    if (s === null) {
      d.style.display = "none";
    } else {
      d.style.display = "";
      if (d.textContent !== s) d.textContent = s;
    }
  });
  return (
    <Html position={position} center zIndexRange={[9, 0]} style={{ pointerEvents: "none" }}>
      <div ref={el} className={`chip chip-${tone}`} style={{ display: "none" }} />
    </Html>
  );
}

// ---- Home station ---------------------------------------------------------

/** The home station's own mat, beside the desk, with its label. */
export function HomeMat() {
  const [cx, , cz] = HOME_MAT.center;
  const [sx, sy, sz] = HOME_MAT.size;
  return (
    <group>
      <mesh position={[cx, -sy / 2, cz]}>
        <boxGeometry args={[sx, sy, sz]} />
        <meshLambertMaterial color={C.homeMat} />
      </mesh>
      {/* Warm rim, so the mat reads as "not AWS" next to the cool desk. */}
      <Lamp position={[cx, 0.005, cz - sz / 2 + 0.03]} size={[sx, 0.01, 0.05]} on={() => 0.5} color={C.home} />
      <Lamp position={[cx, 0.005, cz + sz / 2 - 0.03]} size={[sx, 0.01, 0.05]} on={() => 0.5} color={C.home} />
      <Lamp position={[cx - sx / 2 + 0.03, 0.005, cz]} size={[0.05, 0.01, sz]} on={() => 0.5} color={C.home} />
      <Lamp position={[cx + sx / 2 - 0.03, 0.005, cz]} size={[0.05, 0.01, sz]} on={() => 0.5} color={C.home} />
      <Html position={[cx - 0.6, 0.05, cz + sz / 2 + 0.35]} center zIndexRange={[8, 0]} style={{ pointerEvents: "none" }}>
        <div className="zone-label zone-home">Home · off AWS</div>
      </Html>
      {/* The bench the tickets sit on. */}
      <Block size={[3.5, 0.25, 0.8]} position={[16.2, 0.125, 1.6]} power={() => (homeOn(W()) ? 0.55 : 0.2)} lit={C.home} edgeLit={C.home} />
    </group>
  );
}

/** The home PC: a small tower with a visible GPU card and a heartbeat light. */
export function HomePc() {
  const fan = useRef<THREE.Mesh>(null);
  useFrame((_, dt) => {
    const w = W();
    if (fan.current && !RM()) fan.current.rotation.z += dt * (w.home.state === "busy" ? 9 : homeOn(w) ? 1.5 : 0);
  });
  const p: Num = () => {
    const w = W();
    if (w.home.state === "offline") return 0.12;
    return (w.home.state === "busy" ? 1 : 0.6) * breathe(w.t, w.home.confidence === "inferred");
  };
  return (
    <Pickable id="homeNode" position={POS.homeNode} labelY={2.6} footprint={[1.1, 1.5]}>
      <Block size={[1.0, 1.7, 1.4]} position={[0, 0.85, 0]} power={p} lit={C.home} edgeLit={C.home} />
      {/* Side window with the GPU card behind it. */}
      <mesh position={[0, 0.85, 0.705]}>
        <boxGeometry args={[0.8, 1.4, 0.01]} />
        <meshBasicMaterial color={"#141a40"} />
      </mesh>
      <Block size={[0.7, 0.16, 0.08]} position={[0, 0.7, 0.66]} power={() => (jobResting(W(), "homeModel") ? 1 : homeOn(W()) ? 0.45 : 0.1)} lit={C.violet} edgeLit={C.lavEdge} />
      <mesh ref={fan} position={[0.18, 1.25, 0.712]}>
        <torusGeometry args={[0.13, 0.025, 6, 16]} />
        <meshBasicMaterial color={C.lav} />
      </mesh>
      {/* Heartbeat light: lit while online, flashes on each observed beat. Amber while paused. */}
      <Lamp
        position={[-0.3, 1.5, 0.712]}
        size={[0.14, 0.14, 0.02]}
        on={() => {
          const w = W();
          if (w.home.state === "offline") return 0;
          return Math.max(0.45, flash(w.home.lastSeen, w.t, 1200));
        }}
        color={() => (W().home.state === "paused" ? C.amber : C.aqua)}
      />
      <Bolt position={[0.42, 0.1, 0.71]} r={0.05} />
      <Chip position={[0, 2.15, 0]} tone="warn" text={() => (W().home.state === "paused" ? "paused" : null)} />
    </Pickable>
  );
}

/** One bench slot on the home station: a scanner frame (LAYA) or a model block (llama3). */
function BenchSlot({ id, loc, kind }: { id: "homeLaya" | "homeModel"; loc: JobLocation; kind: "scanner" | "model" }) {
  const busy: Num = () => (jobResting(W(), loc) ? 1 : homeOn(W()) ? 0.4 : 0.1);
  return (
    <Pickable id={id} position={POS[id]} labelAt={[0, 0, 1.0]} footprint={[0.95, 0.8]} shadow={false}>
      {kind === "scanner" ? (
        <>
          <Block size={[0.12, 0.75, 0.7]} position={[-0.42, 0.6, 0]} power={busy} lit={C.home} edgeLit={C.home} />
          <Block size={[0.12, 0.75, 0.7]} position={[0.42, 0.6, 0]} power={busy} lit={C.home} edgeLit={C.home} />
          <Block size={[0.96, 0.1, 0.7]} position={[0, 1.0, 0]} power={busy} lit={C.home} edgeLit={C.home} />
          <Lamp position={[0, 0.93, 0.36]} size={[0.6, 0.05, 0.02]} on={busy} color={C.aqua} />
        </>
      ) : (
        <>
          <Block size={[0.9, 0.5, 0.18]} position={[0, 0.55, -0.32]} power={busy} lit={C.violet} edgeLit={C.lavEdge} />
          <Lamp position={[0, 0.6, -0.22]} size={[0.6, 0.18, 0.02]} on={busy} color={C.violet} />
        </>
      )}
    </Pickable>
  );
}

export const HomeLayaSlot = () => <BenchSlot id="homeLaya" loc="homeLaya" kind="scanner" />;
export const HomeModelSlot = () => <BenchSlot id="homeModel" loc="homeModel" kind="model" />;

/** Posts under the raised forward lane, clear of the belts beneath it. */
const LANE_POSTS = [12.2, 9.6, 7.2, 3.7];
export function ForwardLanePosts() {
  return (
    <group>
      {LANE_POSTS.map((x) => (
        <group key={x} position={[x, 0, 0.95]}>
          <Block size={[0.14, 1.22, 0.14]} position={[0, 0.61, 0]} power={() => 0.4} />
          <Block size={[0.4, 0.05, 0.4]} position={[0, 0.025, 0]} power={() => 0.4} />
        </group>
      ))}
    </group>
  );
}

// ---- Ledger (DynamoDB) ------------------------------------------------------

/** Card-index cabinet: always on, its drawers pulse on writes; the top drawer holds the heartbeat card. */
export function Ledger() {
  const p: Num = () => {
    const w = W();
    return 0.5 + 0.5 * flash(w.pulses.ledger, w.t, 1400);
  };
  return (
    <Pickable id="ledger" position={POS.ledger} labelY={2.0} footprint={[1.2, 0.9]}>
      <Block size={[1.2, 1.2, 0.9]} position={[0, 0.6, 0]} power={p} />
      {[0, 1, 2].map((k) => (
        <group key={k} position={[0, 1.0 - k * 0.36, 0.455]}>
          <mesh>
            <boxGeometry args={[1.0, 0.28, 0.02]} />
            <meshBasicMaterial color={"#1a1d52"} />
          </mesh>
          <Lamp
            position={[0, 0, 0.015]}
            size={[0.26, 0.06, 0.02]}
            on={() => {
              const w = W();
              // Top drawer: heartbeat cards. The others: jobs, steps and leases.
              if (k === 0) return homeOn(w) ? Math.max(0.35, flash(w.home.lastSeen, w.t, 1200)) : 0.1;
              return 0.25 + 0.75 * flash(w.pulses.ledger, w.t, 1000 + k * 300);
            }}
            color={k === 0 ? C.home : C.aqua}
          />
        </group>
      ))}
      {/* Lease tags held: one small tag per lease, warm for home, aqua for cloud. */}
      {[0, 1, 2, 3].map((i) => (
        <Lamp
          key={i}
          position={[-0.39 + i * 0.26, 1.24, 0.2]}
          size={[0.16, 0.06, 0.1]}
          on={() => (leaseAt(W(), i) ? 1 : 0.08)}
          color={() => (leaseAt(W(), i) === "home" ? C.home : C.aqua)}
        />
      ))}
    </Pickable>
  );
}

function leaseAt(w: WorldState, i: number) {
  const held = Object.values(w.jobs).filter((j) => j.lease && j.step !== "done");
  return held[i]?.lease?.owner;
}

// ---- Alarm bells ------------------------------------------------------------

function AlarmBell({ id, queue }: { id: "workflowAlarm" | "gpuAlarm"; queue: AlarmQueue }) {
  const bell = useRef<THREE.Group>(null);
  const needle = useRef<THREE.Mesh>(null);
  const limitMs = (queue === "workflow" ? CONFIG.workflowAlarmSeconds : CONFIG.gpuAlarmSeconds) * 1000;
  const fill = () => clamp01(oldestAgeMs(W(), queue) / limitMs);
  useFrame((_, dt) => {
    const w = W();
    const ringing = w.alarms[queue].state === "ALARM";
    if (bell.current) bell.current.rotation.z = ringing && !RM() ? 0.35 * Math.sin(w.t / 70) : approach(bell.current.rotation.z, 0, 8, dt);
    if (needle.current) {
      // The gauge's bar grows toward the threshold.
      const f = fill();
      needle.current.scale.y = Math.max(0.001, f);
      needle.current.position.y = 0.15 + (0.7 * f) / 2;
    }
  });
  const ringing: Num = () => (W().alarms[queue].state === "ALARM" ? 1 : 0);
  return (
    <Pickable id={id} position={POS[id]} labelAt={[0, 0, 0.8]} footprint={[0.5, 0.5]}>
      <Block size={[0.4, 0.12, 0.4]} position={[0, 0.06, 0]} power={() => 0.45} />
      <Block size={[0.08, 0.9, 0.08]} position={[0, 0.55, -0.1]} power={() => 0.45} />
      <group ref={bell} position={[0, 1.05, -0.1]}>
        <mesh position={[0, -0.12, 0]}>
          <coneGeometry args={[0.2, 0.26, 16, 1, true]} />
          <meshBasicMaterial color={C.amber} side={THREE.DoubleSide} />
        </mesh>
        <mesh position={[0, -0.26, 0]}>
          <sphereGeometry args={[0.05, 8, 6]} />
          <meshBasicMaterial color={C.lavEdge} />
        </mesh>
      </group>
      {/* Age gauge: a glass tube beside the post; inferred, so it breathes. */}
      <mesh position={[0.17, 0.5, 0.05]}>
        <boxGeometry args={[0.08, 0.72, 0.08]} />
        <meshBasicMaterial color={"#141a40"} />
      </mesh>
      <mesh ref={needle} position={[0.17, 0.15, 0.1]}>
        <boxGeometry args={[0.06, 0.7, 0.02]} />
        <meshBasicMaterial color={C.amber} toneMapped={false} />
      </mesh>
      <Lamp position={[-0.17, 0.2, 0.21]} size={[0.1, 0.1, 0.02]} on={ringing} color={C.red} />
    </Pickable>
  );
}

export const WorkflowAlarm = () => <AlarmBell id="workflowAlarm" queue="workflow" />;
export const GpuAlarm = () => <AlarmBell id="gpuAlarm" queue="gpu" />;

// ---- Decision notes on the wake switch and the clock -------------------------

const NOTE_MS = 4_500;

/** The wake switch's decision after its heartbeat glance at the ledger. */
export function DecisionNote() {
  const [x, , z] = POS.lambda;
  return (
    <Chip
      position={[x + 0.2, 2.9, z]}
      tone="home"
      text={() => {
        const w = W();
        const d = w.pulses.decision;
        if (!d || w.t < d.at || w.t - d.at > NOTE_MS) return null;
        return d.kind === "skip" ? "skip: home online" : d.kind === "alarm" ? "alarm: wake tower" : "wake tower";
      }}
    />
  );
}

/** "skipped" on the clock when the morning pre-warm stopped at the wake switch. */
export function PrewarmSkippedNote() {
  const [x, , z] = POS.clock;
  return (
    <Chip
      position={[x, 2.55, z]}
      tone="home"
      text={() => {
        const w = W();
        const s = w.pulses.prewarmSkipped;
        return s !== undefined && w.t >= s && w.t - s < NOTE_MS * 2 ? "skipped: home online" : null;
      }}
    />
  );
}
