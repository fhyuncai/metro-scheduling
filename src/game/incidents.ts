import { TIME_SCALE } from './constants'
import { addLog, EVENT_DEFS, targetLabel } from './events'
import { setSignalControlMode } from './signals'
import type { Dir, GameEvent, GameState, IncidentControl, TrainState } from './types'

export function incidentSignals(s: GameState, event: GameEvent) {
  if (event.target.sectionIdx !== undefined) {
    const i = event.target.sectionIdx
    return [
      { signalType: 'departure' as const, stationIdx: i, dir: 0 as Dir },
      ...(!s.line!.loop ? [{ signalType: 'departure' as const, stationIdx: i + 1, dir: 1 as Dir }] : []),
    ]
  }
  return ([0, 1] as Dir[]).filter((dir) => !s.line!.loop || dir === 0)
    .map((dir) => ({ signalType: 'entry' as const, stationIdx: event.target.stationIdx!, dir }))
}

function signalFor(s: GameState, control: Extract<IncidentControl, { kind: 'signal' }>) {
  return s.signals[control.signalType === 'entry' ? 'entries' : 'departures']
    .find((signal) => signal.stationIdx === control.stationIdx && signal.dir === control.dir)
}

export function initializeIncident(s: GameState, event: GameEvent) {
  const def = EVENT_DEFS.find((value) => value.id === event.defId)
  if (!def?.workMinutes || event.signalFailure || event.work) return
  const [min, max] = def.workMinutes
  event.work = {
    stage: 'awaiting', durationSeconds: Math.round((min + Math.random() * (max - min)) * 60),
    readyAt: null, overdue: false, controls: [],
  }
  const controls = event.work.controls
  const hold = (train: TrainState, next = false) => {
    const mode = next && train.state === 'run' ? 'next' : 'now'
    if (train.hold !== mode) {
      controls.push({ kind: 'hold', trainId: train.id, previous: train.hold, previousUntil: train.heldUntil })
      train.hold = mode
      train.heldUntil = Infinity
    }
    train.statusNote = `${event.title}，${mode === 'next' ? '下一站扣停' : '应急扣停'}`
  }
  if (event.target.trainId) {
    const train = s.trains.find((value) => value.id === event.target.trainId)
    if (train) {
      train.fault = {
        eventId: event.id, kind: event.defId === 'doorFault' ? 'door' : 'breakdown',
        label: event.title, vmax: event.defId === 'doorFault' ? 16.7 : 0, dwellMult: 1,
      }
      hold(train, event.defId === 'doorFault')
    }
  } else if (event.defId === 'flood') {
    const i = event.target.sectionIdx!
    s.slowZones.push({
      eventId: event.id, a: s.geo!.km[i], b: s.geo!.km[i + 1] ?? s.geo!.total,
      limit: 25 / 3.6, reason: event.title, until: Infinity,
    })
    controls.push({ kind: 'zone', sectionIdx: i })
  } else if (event.defId === 'fireAlarm') {
    const station = s.stations[event.target.stationIdx!]
    controls.push({ kind: 'skip', stationIdx: event.target.stationIdx!, previousUntil: station.skipUntil })
    station.skipUntil = Infinity
  } else {
    for (const target of incidentSignals(s, event)) {
      const control: IncidentControl = { kind: 'signal', ...target, previous: 'auto' }
      const signal = signalFor(s, control)
      if (!signal || signal.controlMode === 'closed') continue
      control.previous = signal.controlMode
      controls.push(control)
      setSignalControlMode(s, target.signalType, target.stationIdx, target.dir, 'closed')
    }
    for (const train of s.trains) {
      if (train.state === 'out' || (event.target.sectionIdx !== undefined && train.depotMovement !== null)) continue
      if (event.target.sectionIdx !== undefined) {
        const i = event.target.sectionIdx
        if (train.pos >= s.geo!.km[i] && train.pos < (s.geo!.km[i + 1] ?? s.geo!.total)) hold(train)
      } else if (train.nextStopIdx === event.target.stationIdx) hold(train)
    }
  }
}

export function controlActive(s: GameState, event: GameEvent, control: IncidentControl): boolean {
  if (control.cancelled) return false
  switch (control.kind) {
    case 'signal': return signalFor(s, control)?.controlMode === 'closed'
    case 'hold': return !!s.trains.find((train) => train.id === control.trainId && train.hold !== 'none')
    case 'zone': return s.slowZones.some((zone) => zone.eventId === event.id)
    case 'skip': return s.stations[control.stationIdx].skipUntil > s.time
  }
}

export function controlLabel(s: GameState, control: IncidentControl): string {
  switch (control.kind) {
    case 'signal': return `${s.line!.stations[control.stationIdx].name}${control.dir === 0 ? '下行' : '上行'}${control.signalType === 'entry' ? '入站' : '出站'}信号常闭`
    case 'hold': return `${s.trains.find((train) => train.id === control.trainId)?.num ?? '已离线'}号列车扣停`
    case 'zone': return '区间临时限速25km/h'
    case 'skip': return `${s.line!.stations[control.stationIdx].name}站持续跳停`
  }
}

export function cancelIncidentControl(
  s: GameState, event: GameEvent, index: number, release: (train: TrainState) => void,
) {
  const control = event.work?.controls[index]
  if (!control || control.cancelled) return
  if (controlActive(s, event, control)) {
    switch (control.kind) {
      case 'signal': setSignalControlMode(s, control.signalType, control.stationIdx, control.dir, control.previous); break
      case 'zone': s.slowZones = s.slowZones.filter((zone) => zone.eventId !== event.id); break
      case 'skip': s.stations[control.stationIdx].skipUntil = control.previousUntil; break
      case 'hold': {
        const train = s.trains.find((value) => value.id === control.trainId)
        if (train) {
          if (control.previous === 'none') release(train)
          else { train.hold = control.previous; train.heldUntil = control.previousUntil }
        }
        break
      }
    }
  }
  control.cancelled = true
  addLog(s, `${controlLabel(s, control)}：已撤销事件指令${event.work?.stage !== 'ready' ? '（现场仍在处置）' : ''}`, 'info')
}

export function incidentStatus(s: GameState, event: GameEvent): string {
  if (event.target.trainId && s.trains.some((train) => train.id === event.target.trainId && train.toDepot)) return '故障车清客回库中'
  if (event.work?.stage === 'ready') return '现场确认完成 · 请恢复控制'
  if (event.work?.stage === 'working') return '现场紧急处置中'
  return event.work?.overdue ? '响应超时 · 影响仍在持续' : '防护已生效 · 待联系现场'
}

export function workLabel(event: GameEvent): string {
  return ({ doorFault: '联系司机排查车门', breakdown: '联系司机应急复位', flood: '联系巡检排水',
    trackForeign: '联系现场清障', powerFault: '联系供电恢复', fireAlarm: '通知站务核查',
    passengerFall: '通知站务紧急救援' } as Record<string, string>)[event.defId] ?? '联系现场处置'
}

export function startIncidentWork(s: GameState, event: GameEvent) {
  if (!event.work || event.work.stage !== 'awaiting') return
  event.work.stage = 'working'
  event.work.readyAt = s.time + event.work.durationSeconds / TIME_SCALE
  const record = s.eventLog.find((value) => value.id === event.id)
  if (record) record.outcome = '已联系现场，紧急处置中'
  addLog(s, `${targetLabel(s, event.target)}${workLabel(event)}，预计${Math.ceil(event.work.durationSeconds / 60)}运营分钟反馈`, 'info')
}

export function stepIncident(s: GameState, event: GameEvent) {
  const work = event.work!
  const train = s.trains.find((value) => value.id === event.target.trainId)
  const returned = !!event.target.trainId && !train
  if (returned) work.stage = 'ready'
  if (work.stage === 'awaiting' && !work.overdue && s.time > event.timeoutAt && !train?.toDepot) {
    work.overdue = true
    s.stats.missed++
    s.stats.safety = Math.max(0, s.stats.safety - (EVENT_DEFS.find((def) => def.id === event.defId)?.timeoutPenalty ?? 10))
    addLog(s, `${targetLabel(s, event.target)}${event.title}响应超时，现场影响继续`, 'danger')
  }
  const waitingAtStation = event.defId !== 'doorFault' || !train || train.state === 'held' || train.state === 'dwell' || train.toDepot
  if (work.stage === 'working' && s.time >= work.readyAt! && waitingAtStation) {
    work.stage = 'ready'
    if (train?.fault?.eventId === event.id && !train.toDepot) train.fault = null
    const record = s.eventLog.find((value) => value.id === event.id)
    if (record) record.outcome = '现场确认完成，等待恢复控制'
    addLog(s, `${targetLabel(s, event.target)}${event.title}现场已确认完成，请恢复相关控制`, 'ok')
  }
  if (work.stage === 'ready' && !train?.toDepot && work.controls.every((control) => !controlActive(s, event, control))) {
    event.answered = true
    if (!work.overdue) s.stats.resolved++
    const record = s.eventLog.find((value) => value.id === event.id)
    if (record) record.outcome = returned ? '故障车已回库' : `已恢复运营${work.overdue ? '（曾超时）' : ''}`
    addLog(s, `${targetLabel(s, event.target)}${event.title}处置完成`, 'ok')
  }
}
