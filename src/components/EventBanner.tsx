import type { Action, GameState } from '../game/types'
import { EVENT_DEFS, targetLabel } from '../game/events'
import { fmtClock, fmtCountdown } from '../game/engine'
import { signalFailureStatus } from '../game/signalFailure'
import { incidentStatus } from '../game/incidents'

export default function EventBanner({
  s,
  dispatch,
}: {
  s: GameState
  dispatch: (a: Action) => void
}) {
  const evs = s.events.filter((e) => !e.answered)
  if (!evs.length && s.eventLog.length === 0) return null
  const latest = s.eventLog[s.eventLog.length - 1]
  return (
    <div className="ev-banner">
      {evs.map((ev) => {
        const remain = fmtCountdown(ev.timeoutAt - s.time)
        const sev = EVENT_DEFS.find((d) => d.id === ev.defId)?.severity ?? 'warn'
        return (
          <button
            key={ev.id}
            className={`ev-card ${sev}`}
            onClick={() => dispatch({ type: 'openEvent', eventId: ev.id })}
          >
            <span className="ev-ico">⚠</span>
            <span className="ev-title">
              {targetLabel(s, ev.target)}
              {ev.title}
            </span>
            <span className="ev-remain">{ev.work ? incidentStatus(s, ev) : ev.signalFailure ? signalFailureStatus(s, ev) : `限时 ${remain}`}</span>
            <span className="ev-go">处理 ›</span>
          </button>
        )
      })}
      {latest && (
        <button className="ev-all" onClick={() => dispatch({ type: 'openEventLog' })}>
          <span className="ev-ico">📋</span>
          <span className="ev-title">
            {latest.label}
            {latest.title}
          </span>
          <span className="ev-remain">{fmtClock(latest.time)}</span>
          <span className="ev-go">全部 ›</span>
        </button>
      )}
    </div>
  )
}
