import { useShallow } from "zustand/react/shallow";
import type { RunSummary } from "../data/remote";
import { runtimeAt } from "../model/state";
import { CONFIG, SAMPLE } from "../model/timings";
import { useDashboard } from "../store";
import { duration, usd } from "./format";
import { useRates } from "./rates";
import { TOUR } from "../content/tour";

const H = 3_600_000;

/**
 * Cost panel on the desk corner. Billed figures come from Cost Explorer (via
 * costs.json) and are labelled as billed; everything else is an estimate with
 * its assumptions stated.
 */
export function Ledger() {
  const rates = useRates();
  const mode = useDashboard((s) => s.mode);
  const focused = useDashboard((s) => s.tour !== null && TOUR[s.tour].panel === "ledger");
  const v = useDashboard(
    useShallow((s) => {
      const rt = runtimeAt(s.world, s.now);
      const span = Math.max(0, s.now - s.timeline.srcStart);
      return {
        gpuS: Math.round(rt.gpuMs / 1000),
        cpS: Math.round(rt.cpMs / 1000),
        spanS: Math.round(span / 1000),
      };
    }),
  );
  const billed = useDashboard(
    useShallow((s) => {
      const b = s.costs?.billed;
      if (!b || "error" in b) return null;
      const m = b.months[b.months.length - 1];
      return m ?? null;
    }),
  );
  const floor = useDashboard((s) => {
    const b = s.costs?.billed;
    return b && !("error" in b) ? b.floor ?? null : null;
  });
  const billedError = useDashboard((s) => (s.costs?.billed && "error" in s.costs.billed ? s.costs.billed.error : null));
  const prewarm = useDashboard(useShallow((s) => idlePrewarms(s.recorded, billed?.month)));
  const avoided = useDashboard(
    useShallow((s) => (s.mode === "replay" ? { jobs: s.world.counters.byExecutor.home, skipped: s.world.pulses.prewarmSkipped !== undefined ? 1 : 0 } : homeAvoided(s.recorded, billed?.month))),
  );

  const paid = (v.gpuS * 1000 / H) * rates.gpu + (v.cpS * 1000 / H) * rates.controlPlane;
  const alwaysOn = (v.spanS * 1000 / H) * (rates.gpu + rates.controlPlane);
  const saved = alwaysOn > 0 ? Math.max(0, 1 - paid / alwaysOn) : 0;
  const showRun = mode === "replay";
  const credits = billed?.credits ?? 0;
  const prewarmCost = (prewarm.cpSeconds * 1000 / H) * rates.controlPlane;
  const avoidedCost = ((avoided.jobs + avoided.skipped) * AVOIDED_WAKE_S * 1000 / H) * rates.controlPlane;

  return (
    <section className={`panel ledger${focused ? " tour-focus" : ""}`} aria-label="Cost">
      <div className="ledger-row big">
        <span>Compute now</span>
        <b>${rates.nowPerHour.toFixed(2)}/h</b>
      </div>
      {floor && floor.monthly > 0 && (
        <div className="ledger-row" title={floor.parts.map((p) => `${p.name} ${usd(p.monthly)}/mo`).join(", ")}>
          <span>Asleep floor (storage)</span>
          <b>{usd(floor.monthly)}/mo</b>
        </div>
      )}
      {focused && !(floor && floor.monthly > 0) && (
        <div className="ledger-row">
          <span>Asleep floor (storage)</span>
          <b title="Measured from billing data when the site is connected to AWS">not loaded</b>
        </div>
      )}
      {billed && (
        <>
          <div className="ledger-row">
            <span>
              Usage {monthName(billed.month)}
              {billed.partial ? " so far" : ""}
            </span>
            <b>{usd(billed.total)}</b>
          </div>
          {credits !== 0 && (
            <div className="ledger-row">
              <span>Credits applied</span>
              <b>{usd(credits)}</b>
            </div>
          )}
          {billed.components && billed.components.length > 0 && (
            <details className="ledger-detail">
              <summary>By component</summary>
              {billed.components.map((c) => (
                <div className="ledger-row" key={c.name}>
                  <span>{c.name}</span>
                  <b>{usd(c.amount)}</b>
                </div>
              ))}
              {prewarm.count > 0 && (
                <div className="ledger-row">
                  <span>Morning wakes with no GPU work ({prewarm.count}), est.</span>
                  <b>{usd(prewarmCost)}</b>
                </div>
              )}
            </details>
          )}
        </>
      )}
      {avoided.jobs + avoided.skipped > 0 && (
        <div
          className="ledger-row"
          title={`${avoided.jobs} job${avoided.jobs === 1 ? "" : "s"} done at home and ${avoided.skipped} pre-warm${avoided.skipped === 1 ? "" : "s"} skipped, each counted as one tower wake (boot, services, ${CONFIG.watchdogIdleSeconds / 60} idle minutes) at the tower's rate. Not billed: an estimate of what AWS would have charged.`}
        >
          <span>Cloud time avoided by the home PC (estimate, not billed)</span>
          <b>{usd(avoidedCost)}</b>
        </div>
      )}
      {showRun && (
        <>
          <div className="ledger-row">
            <span>GPU time this run</span>
            <b>{duration(v.gpuS * 1000)}</b>
          </div>
          <div className="ledger-row">
            <span>Paid vs always on</span>
            <b>
              {usd(paid)} / {usd(alwaysOn)}
            </b>
          </div>
          <div className="meter" aria-hidden="true">
            <span style={{ width: `${alwaysOn > 0 ? Math.min(100, (paid / alwaysOn) * 100) : 0}%` }} />
          </div>
        </>
      )}
      <p className="muted small">
        {showRun && saved > 0 ? `${Math.round(saved * 100)}% less over ${duration(v.spanS * 1000)}. ` : ""}
        {showRun ? "Always on means GPU and tower running the whole time; disks cost the same either way and are left out. " : ""}
        {floor && floor.monthly > 0
          ? `Disks and snapshots are billed even while everything sleeps; floor measured over the last ${floor.days} billed days. `
          : ""}
        {rates.basis === "list" ? "Estimates use AWS list prices." : "Estimates use sample rates."}
        {billed ? " Usage from Cost Explorer, before credits, up to a day behind." : ""}
        {billedError ? " Billed costs unavailable." : ""}
      </p>
    </section>
  );
}

/**
 * Tower time one wake costs when nothing else is running: boot, services ready, then the idle timer's
 * wait before it stops. Sample durations; jobs close together would share a wake, so this is an upper estimate.
 */
const AVOIDED_WAKE_S = SAMPLE.cpBootSeconds + SAMPLE.podsReadySeconds + CONFIG.watchdogIdleSeconds;

/** Jobs the home PC finished and pre-warms it made unnecessary, in this month's recorded runs. */
function homeAvoided(runs: RunSummary[] | null | undefined, month: string | undefined) {
  let jobs = 0;
  let skipped = 0;
  for (const r of runs ?? []) {
    if (month && new Date(r.start).toISOString().slice(0, 7) !== month) continue;
    jobs += r.homeJobs ?? 0;
    skipped += r.prewarmsSkipped ?? 0;
  }
  return { jobs, skipped };
}

/**
 * Recorded runs that started at the morning pre-warm and never used the GPU.
 * A skipped pre-warm (home PC online) woke nothing, so it does not count.
 * An estimate: the tower time is priced at list, and a run with CPU-only jobs
 * in it would also count.
 */
function idlePrewarms(runs: RunSummary[] | null | undefined, month: string | undefined) {
  const [hh, mm] = CONFIG.prewarmUtc.split(":").map(Number);
  let count = 0;
  let cpSeconds = 0;
  for (const r of runs ?? []) {
    const d = new Date(r.start);
    if (month && d.toISOString().slice(0, 7) !== month) continue;
    const minutes = d.getUTCHours() * 60 + d.getUTCMinutes() - (hh * 60 + mm);
    if (minutes >= -1 && minutes <= 5 && r.gpuSeconds === 0 && r.controlPlaneSeconds > 0 && !(r.prewarmsSkipped ?? 0)) {
      count += 1;
      cpSeconds += r.controlPlaneSeconds;
    }
  }
  return { count, cpSeconds };
}

function monthName(ym: string): string {
  const [y, m] = ym.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString("en-GB", { month: "long", timeZone: "UTC" });
}
