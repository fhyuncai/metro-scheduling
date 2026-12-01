import type { Action, GameState } from '../game/types'
import { EVENT_DEFS, targetLabel, trainLabel } from '../game/events'
import { fmtCountdown } from '../game/engine'
import { TIME_SCALE } from '../game/constants'
import { signalFailureStatus, signalRepairComplete } from '../game/signalFailure'
import IncidentPanel from './IncidentPanel'

export default function EventModal({
  s,
  dispatch,
}: {
  s: GameState
  dispatch: (a: Action) => void
}) {
  const ev = s.events.find((x) => x.id === (s.modal?.kind === 'event' ? s.modal.eventId : ''))
  if (!ev) return null
  const def = EVENT_DEFS.find((d) => d.id === ev.defId)!
  const remain = fmtCountdown(ev.timeoutAt - s.time)

  if (ev.work) {
    return <div className="modal-mask"><div className={`modal ev-${def.severity}`}>
      <div className="modal-head"><span className="ev-ico">⚠</span><h3>{targetLabel(s, ev.target)}{ev.title}</h3></div>
      <p className="modal-desc">{ev.desc}</p>
      <IncidentPanel s={s} event={ev} dispatch={dispatch} />
      <button className="later" onClick={() => dispatch({ type: 'closeModal' })}>返回调度台</button>
      <p className="signal-control-note">详情页暂停，返回调度台后继续。预计时长按运营时钟计算。</p>
    </div></div>
  }

  if (ev.signalFailure) {
    const failure = ev.signalFailure
    return (
      <div className="modal-mask">
        <div className="modal ev-danger">
          <div className="modal-head"><span className="ev-ico">🚦</span><h3>{targetLabel(s, ev.target)}出站信号故障</h3></div>
          <p className="modal-desc">{ev.desc}</p>
          <div className="incident-progress" role="status">
            <b>{signalFailureStatus(s, ev)}</b>
            <p>{failure.repairAt === null
              ? `联系抢修剩余 ${fmtCountdown((ev.timeoutAt - s.time) * TIME_SCALE)}（游戏时间）`
              : signalRepairComplete(s, ev)
                ? '设备已修复，切回自动后恢复正常发车。'
                : `预计修复还需 ${fmtCountdown((failure.repairAt - s.time) * TIME_SCALE)}（游戏时间）`}</p>
            <p>已人工放行 {failure.manualReleases} 列。开放一次为人工授权，不检查闭塞占用，通过后自动收回。</p>
          </div>
          <div className="modal-opts">
            <button className="opt" disabled={failure.repairAt !== null} onClick={() => dispatch({ type: 'requestSignalRepair', eventId: ev.id })}>
              <b>{failure.repairAt === null ? '联系信号工抢修' : '已联系抢修'}</b>
              <span>预计 {fmtCountdown(failure.durationSeconds ?? 180)}（运营时间），期间由调度逐列放行。</span>
            </button>
            <button className="opt" onClick={() => dispatch({ type: 'focusEventSignal', eventId: ev.id })}>
              <b>前往故障信号</b><span>定位到运行图上的信号，查看进路并操作。</span>
            </button>
          </div>
          <button className="later" onClick={() => dispatch({ type: 'closeModal' })}>返回调度台（继续计时）</button>
          <p className="signal-control-note">查看详情期间暂停；关闭详情后抢修和列车运行继续。</p>
        </div>
      </div>
    )
  }

  return (
    <div className="modal-mask">
      <div className={`modal ev-${def.severity}`}>
        <div className="modal-head">
          <span className="ev-ico">⚠</span>
          <h3>{targetLabel(s, ev.target)}{def.title}</h3>
          <span className="ev-countdown">限时 {remain}</span>
        </div>
        <p className="modal-desc">
          {ev.desc}
          {def.kind === 'train' && ev.target.trainId && (
            <small>（{trainLabel(s, ev.target.trainId)}）</small>
          )}
        </p>
        <div className="modal-opts">
          {def.options.map((o, i) => (
            <button
              key={i}
              className="opt"
              onClick={() => dispatch({ type: 'answerEvent', eventId: ev.id, optionIdx: i })}
            >
              <b>{o.label}</b>
              <span>{o.hint}</span>
              {o.riskText && <small className="risk">风险：{o.riskText}</small>}
            </button>
          ))}
        </div>
        <button className="later" onClick={() => dispatch({ type: 'closeModal' })}>
          稍后处理（计时继续）
        </button>
      </div>
    </div>
  )
}
