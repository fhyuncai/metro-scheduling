import type { Action, GameEvent, GameState } from '../game/types'
import { controlActive, controlLabel, incidentStatus, workLabel } from '../game/incidents'
import { fmtCountdown } from '../game/engine'
import { TIME_SCALE } from '../game/constants'

export default function IncidentPanel({ s, event, dispatch, controlIndexes }: {
  s: GameState
  event: GameEvent
  dispatch: (action: Action) => void
  controlIndexes?: number[]
}) {
  const work = event.work
  if (!work) return null
  return (
    <section className="incident-progress" aria-label={`${event.title}现场控制`}>
      <b>{event.title} · {incidentStatus(s, event)}</b>
      <p>{work.stage === 'working'
        ? `预计反馈 ${fmtCountdown((work.readyAt! - s.time) * TIME_SCALE)}（运营时间）`
        : work.stage === 'awaiting'
          ? `预计处置 ${fmtCountdown(work.durationSeconds)}；响应剩余 ${fmtCountdown((event.timeoutAt - s.time) * TIME_SCALE)}`
          : '请检查并恢复下面的控制；可逐项手动撤销。'}</p>
      {work.controls.map((control, index) => {
        if (controlIndexes && !controlIndexes.includes(index)) return null
        const active = controlActive(s, event, control)
        return <div className="incident-control" key={index}>
          <span>{controlLabel(s, control)} · {active ? '生效中' : '已解除/手动接管'}</span>
          <button className="btn" onClick={() => dispatch({ type: 'focusIncidentControl', eventId: event.id, controlIdx: index })}>定位</button>
          <button className="btn" disabled={!active} onClick={() => dispatch({ type: 'cancelIncidentControl', eventId: event.id, controlIdx: index })}>撤销</button>
        </div>
      })}
      {work.stage === 'awaiting' && <button className="btn good" onClick={() => dispatch({ type: 'startIncidentWork', eventId: event.id })}>{workLabel(event)}</button>}
      {work.stage === 'ready' && <button className="btn good" onClick={() => dispatch({ type: 'restoreIncident', eventId: event.id })}>恢复本事件控制</button>}
      {event.target.trainId && s.trains.some((train) => train.id === event.target.trainId && !train.toDepot) &&
        <button className="btn" onClick={() => dispatch({ type: 'removeTrain', trainId: event.target.trainId! })}>安排清客回库</button>}
      <p>此处与信号、列车、车站面板共享状态；手动撤销后不会被事件重新施加。</p>
    </section>
  )
}
