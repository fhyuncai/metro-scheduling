import { useState } from 'react'
import type { Action, GameState } from '../game/types'
import { CROWD_HUB, CROWD_NORMAL, HUB_TRANSFERS, transferCount } from '../game/constants'
import { dispatchTasks } from '../game/operations'
import { desiredServiceFleet } from '../game/servicePlan'

export default function OperationsPanel({ s, dispatch }: { s: GameState; dispatch: (action: Action) => void }) {
  const [view, setView] = useState<'tasks' | 'overview' | null>(null)
  const tasks = dispatchTasks(s)
  const ready = tasks.filter((task) => task.status === '可办理').length
  return <section className="operations-panel" aria-label="调度总览">
    <div className="operations-tabs">
      <button aria-expanded={view === 'tasks'} className={view === 'tasks' ? 'on' : ''} onClick={() => setView(view === 'tasks' ? null : 'tasks')}>
        调度待办 <b>{tasks.length}</b>{ready > 0 && <i>{ready}项可办理</i>}
      </button>
      <button aria-expanded={view === 'overview'} className={view === 'overview' ? 'on' : ''} onClick={() => setView(view === 'overview' ? null : 'overview')}>线路总览</button>
      <span>计划运用 {desiredServiceFleet(s)}列</span>
    </div>
    {view === 'tasks' && <div className="operations-content task-list">
      {tasks.length === 0 && <p className="operations-empty">正常按图运行，暂无待办</p>}
      {tasks.map((task) => <button className="dispatch-task" key={task.key} onClick={() => dispatch({ type: 'focusControl', kind: task.kind, id: task.id })}>
        <span><b>{task.title}</b><small>{task.detail}</small></span>
        <em className={task.status === '可办理' ? 'ready' : ''}>{task.status} ›</em>
      </button>)}
    </div>}
    {view === 'overview' && <div className="operations-content">
      <p className="overview-legend">点站名定位 · 黄：客流拥挤 · 红：故障或扣车 · 蓝：折返中</p>
      <div className="station-overview">{s.stations.map((station, i) => {
        const waiting = station.wait[0] + station.wait[1]
        const threshold = transferCount(s.line!.stations[i].tr) >= HUB_TRANSFERS ? CROWD_HUB : CROWD_NORMAL
        const incident = s.events.some((event) => !event.answered && (event.target.stationIdx === i || event.target.sectionIdx === i))
        const held = s.trains.some((train) => train.stopIdx === i && train.hold !== 'none')
        const turning = s.trains.some((train) => train.stopIdx === i && train.state === 'turnback')
        const state = incident || held ? 'alert' : waiting > threshold ? 'crowded' : turning ? 'turning' : ''
        return <button key={i} className={state} onClick={() => dispatch({ type: 'focusControl', kind: 'station', id: String(i) })}>
          <span>{s.line!.stations[i].name}</span><small>{turning ? '折返中' : `${Math.round(waiting)}人`}</small>
        </button>
      })}</div>
    </div>}
  </section>
}
