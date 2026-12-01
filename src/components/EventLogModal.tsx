import type { Action, GameState } from '../game/types'
import { fmtClock } from '../game/engine'

export default function EventLogModal({
  s,
  dispatch,
}: {
  s: GameState
  dispatch: (a: Action) => void
}) {
  const items = [...s.eventLog].reverse()
  return (
    <div className="modal-mask" onClick={() => dispatch({ type: 'closeModal' })}>
      <div className="modal evlog" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <span className="ev-ico">📋</span>
          <h3>全部事件</h3>
          <button className="evlog-close" onClick={() => dispatch({ type: 'closeModal' })}>
            关闭
          </button>
        </div>
        <div className="evlog-list">
          {items.length === 0 && <p className="modal-desc">本班次暂无事件记录</p>}
          {items.map((e) => (
            <div key={e.id} className={`evlog-item ${e.level}`}>
              <div className="evlog-top">
                <span className={`evlog-tag ${e.level}`}>
                  {e.level === 'minor' ? '普通' : '重要'}
                </span>
                <b>
                  {e.label}
                  {e.title}
                </b>
                <span className="evlog-time">{fmtClock(e.time)}</span>
              </div>
              <p className="evlog-desc">{e.desc}</p>
              <span className={`evlog-outcome${e.outcome === '未及时处置' ? ' miss' : ''}`}>
                {e.outcome}
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
