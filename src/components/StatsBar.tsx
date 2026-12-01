import type { GameState } from '../game/types'

export default function StatsBar({ s }: { s: GameState }) {
  const st = s.stats
  const punct = st.arrivals ? Math.round((100 * st.punctual) / st.arrivals) : 100
  const avgWait = st.boardTotal ? (st.waitTotal / st.boardTotal).toFixed(1) : '—'
  return (
    <div className="statsbar">
      <div className="stat">
        <b>{punct}%</b>
        <span>准点率</span>
      </div>
      <div className="stat">
        <b>{Math.round(st.satisfaction)}</b>
        <span>满意度</span>
      </div>
      <div className="stat">
        <b>{Math.round(st.safety)}</b>
        <span>安全分</span>
      </div>
      <div className="stat">
        <b>{avgWait}m</b>
        <span>平均候车</span>
      </div>
      <div className="stat">
        <b>
          {s.trains.length}
          <small>/{s.fleet.max}</small>
        </b>
        <span>运营列车</span>
      </div>
      <div className="stat">
        <b>{s.fleet.spare}</b>
        <span>备用车</span>
      </div>
    </div>
  )
}
