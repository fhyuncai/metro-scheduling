import { useState } from 'react'
import { LINES } from '../game/data'
import { SCENARIOS, scenarioStartTime } from '../game/scenarios'
import { fmtClock } from '../game/engine'
import type { GameConfig } from '../game/types'

export default function Home({ onStart }: { onStart: (cfg: GameConfig) => void }) {
  const [lineId, setLineId] = useState<string | null>(null)
  const [scenarioId, setScenarioId] = useState<string>('weekday')

  const line = LINES.find((l) => l.id === lineId)
  const shiftStart = scenarioStartTime(scenarioId)

  return (
    <div className="home">
      <header className="home-head">
        <h1>
          地铁调度模拟器 <span className="home-sub">· 上海地铁</span>
        </h1>
        <p>
          你是一位值班调度员。选择一条线路投入运营，应对大客流、设备故障、恶劣天气等各类事件，
          确保列车安全准点地把乘客送到目的地。
        </p>
      </header>

      <section className="home-sec">
        <h2>① 选择线路</h2>
        <div className="line-grid">
          {LINES.map((l) => (
            <button
              key={l.id}
              className={`line-btn ${lineId === l.id ? 'on' : ''}`}
              onClick={() => setLineId(l.id)}
            >
              <span className="line-dot" style={{ background: l.color }} />
              <span>{l.name}</span>
              <span className="line-stn">{l.stations.length}站</span>
            </button>
          ))}
        </div>
        {line && (
          <div className="line-info" style={{ borderColor: line.color }}>
            <div>
              <b>{line.name}</b>
              <span>
                {line.stations[0].name} → {line.stations[line.stations.length - 1].name}
                {line.loop ? '（环线）' : ''}
              </span>
            </div>
            {line.note && <small>{line.note}</small>}
          </div>
        )}
      </section>

      <section className="home-sec">
        <h2>② 选择班次</h2>
        <div className="scen-grid">
          {SCENARIOS.map((sc) => (
            <button
              key={sc.id}
              className={`scen-btn ${scenarioId === sc.id ? 'on' : ''}`}
              onClick={() => setScenarioId(sc.id)}
            >
              <span className="scen-icon">{sc.icon}</span>
              <div>
                <b>{sc.name}</b>
                <small>{sc.desc}</small>
              </div>
            </button>
          ))}
        </div>
      </section>

      <button
        className="start-btn"
        disabled={!lineId}
        onClick={() => lineId && onStart({ lineId, scenarioId })}
      >
        {lineId ? `开始值乘 ${line?.name} · ${SCENARIOS.find((s) => s.id === scenarioId)?.name}` : '请先选择线路'}
      </button>

      <footer className="home-foot">
        本班 {fmtClock(shiftStart)} 开始 · 末班 22:30 发车 · 末班车回库后收班
      </footer>
    </div>
  )
}
