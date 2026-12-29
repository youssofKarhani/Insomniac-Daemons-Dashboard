import { useDashboard } from "../store";

/** Shows both workers: the home PC takes the job, then AWS wakes, uses the GPU and goes back to sleep. */
const SHOWCASE = "sample:home-forwards";

/**
 * Live is a still scene while AWS sleeps, which is most of the time. This says why and offers
 * something that moves. It stays out of the way whenever there is live activity to look at.
 */
export function AsleepCard() {
  const show = useDashboard(
    (s) =>
      s.mode === "live" &&
      s.live.status !== "connecting" &&
      s.world.cp.state === "stopped" &&
      s.world.gpu.state === "none" &&
      s.world.home.state !== "busy",
  );
  const { loadSource, startTour } = useDashboard.getState();
  if (!show) return null;
  return (
    <section className="panel asleep" aria-labelledby="asleep-title">
      <h2 id="asleep-title">AWS is asleep, as designed</h2>
      <p className="muted">The machines switch on only when a job needs them. See what happens when one arrives.</p>
      <div className="asleep-actions">
        <button className="primary-btn" onClick={() => loadSource(SHOWCASE)}>
          ▶ Watch a job run
        </button>
        <button className="ghost" onClick={startTour}>
          Take the guided tour
        </button>
      </div>
    </section>
  );
}
