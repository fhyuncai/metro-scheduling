import type { Action, GameState } from '../game/types'
import { fmtClock } from '../game/engine'
import { SCENARIOS } from '../game/scenarios'

export default function Summary({
  s,
  dispatch,
}: {
  s: GameState
  dispatch: (a: Action) => void
}) {
  const st = s.stats
  const punct = st.arrivals ? (100 * st.punctual) / st.arrivals : 100
  const eff = st.effCount ? (100 * st.effSum) / st.effCount : 100
  const avgWait = st.boardTotal ? st.waitTotal / st.boardTotal : 0
  const scen = SCENARIOS.find((x) => x.id === s.cfg!.scenarioId)
  const items = [
    { label: '准点率', v: punct, color: '#4cd97b' },
    { label: '乘客满意度', v: st.satisfaction, color: '#4db2ff' },
    { label: '安全分', v: st.safety, color: '#ffd24d' },
    { label: '运行效率', v: eff, color: '#c084fc' },
  ]

  const gradeColor = { S: '#ffd24d', A: '#4cd97b', B: '#4db2ff', C: '#ff9a4d', D: '#ff5d6c' }[
    s.grade as 'S'
  ]

  return (
    <div className="summary">
      <div className="sum-grade" style={{ borderColor: gradeColor }}>
        <div className="grade" style={{ color: gradeColor }}>
          {s.grade}
        </div>
        <div className="score">{s.score} 分</div>
        <div className="sum-title">
          {s.line!.name} · {scen?.name} 班次
        </div>
      </div>

      <div className="sum-bars">
        {items.map((it) => (
          <div className="sbar" key={it.label}>
            <div className="sbar-label">
              <span>{it.label}</span>
              <b>{Math.round(it.v)}</b>
            </div>
            <div className="sbar-track">
              <i style={{ width: `${Math.max(0, Math.min(100, it.v))}%`, background: it.color }} />
            </div>
          </div>
        ))}
      </div>

      <div className="sum-grid">
        <div>
          <b>{st.boardTotal.toLocaleString()}</b>
          <span>输送客流</span>
        </div>
        <div>
          <b>{avgWait.toFixed(1)}min</b>
          <span>平均候车</span>
        </div>
        <div>
          <b>{st.resolved}</b>
          <span>处置事件</span>
        </div>
        <div>
          <b className={st.missed ? 'bad' : ''}>{st.missed}</b>
          <span>遗漏事件</span>
        </div>
        <div>
          <b>{st.nearMiss}</b>
          <span>险情</span>
        </div>
        <div>
          <b>{s.fleet.spare}</b>
          <span>备用车结余</span>
        </div>
      </div>

      <div className="sum-log">
        <h4>调度日志</h4>
        <div className="log-list">
          {s.log.map((l, i) => (
            <div className={`log-row ${l.kind}`} key={i}>
              <span className="log-time">{fmtClock(l.time)}</span>
              <span>{l.text}</span>
            </div>
          ))}
        </div>
      </div>

      <div className="sum-actions">
        <button className="btn good" onClick={() => dispatch({ type: 'restart' })}>
          返回线路选择
        </button>
      </div>
    </div>
  )
}
