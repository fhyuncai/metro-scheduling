import { MEDICAL_DWELL } from './constants'
import type { EventDef, EventTarget, GameState } from './types'
import { cancelSignalRequests } from './signals'

export function trainLabel(s: GameState, id: string): string {
  const t = s.trains.find((x) => x.id === id)
  return t ? `${t.num}号列车` : '该列车'
}

export function stationName(s: GameState, idx: number): string {
  return s.line!.stations[idx].name
}

export function sectionName(s: GameState, idx: number): string {
  const n = s.line!.stations.length
  const a = stationName(s, idx % n)
  const b = stationName(s, (idx + 1) % n)
  return `${a}—${b}`
}

// 事件目标的可读名称：列车用编号，站点用站名，区间用两端站名。
export function targetLabel(s: GameState, t: EventTarget): string {
  if (t.trainId) return trainLabel(s, t.trainId)
  if (t.stationIdx !== undefined) return `${stationName(s, t.stationIdx)}站`
  if (t.sectionIdx !== undefined) return `${sectionName(s, t.sectionIdx)}区间`
  return ''
}

function pickRandomTrain(s: GameState, inRun: boolean): EventTarget | null {
  const cands = s.trains.filter(
    (t) => t.state !== 'out' && t.state !== 'turnback' && t.fault === null && !t.toDepot && t.depotMovement === null &&
      !s.events.some((event) => !event.answered && event.target.trainId === t.id) && (!inRun || t.state === 'run'),
  )
  if (!cands.length) return null
  const t = cands[Math.floor(Math.random() * cands.length)]
  const n = s.line!.stations.length
  const sections = s.line!.loop ? n : n - 1
  const normalized = s.line!.loop
    ? ((t.pos % s.geo!.total) + s.geo!.total) % s.geo!.total
    : Math.max(0, Math.min(s.geo!.total, t.pos))
  let sectionIdx = sections - 1
  for (let index = 0; index < sections; index++) {
    const end = index === n - 1 ? s.geo!.total : s.geo!.km[index + 1]
    if (normalized < end) {
      sectionIdx = index
      break
    }
  }
  return { trainId: t.id, sectionIdx }
}

function pickRandomSection(s: GameState): EventTarget {
  const n = s.line!.stations.length
  const sections = s.line!.loop ? n : n - 1
  return { sectionIdx: Math.floor(Math.random() * sections) }
}

function pickAnyStation(s: GameState): EventTarget {
  return { stationIdx: Math.floor(Math.random() * s.line!.stations.length) }
}

// 时长是用于短时应急处置的游戏参数，单位为运营时钟分钟。
export const EVENT_DEFS: EventDef[] = [
  {
    id: 'doorFault', title: '车门故障', kind: 'train', severity: 'danger',
    timeoutMin: 3, timeoutPenalty: 12, workMinutes: [1, 3], weight: () => 1,
    pickTarget: (s) => pickRandomTrain(s, false),
    makeDesc: (t, s) => `${trainLabel(s, t.trainId!)}车门状态异常，已安排下一站扣停。请联系司机排查，修复后放行；也可安排清客回库。`,
    options: [],
  },
  {
    id: 'signalFault', title: '出站信号故障', kind: 'station', severity: 'danger',
    timeoutMin: 3, timeoutPenalty: 10, workMinutes: [3, 6],
    weight: (s) => s.events.some((event) => event.signalFailure && !event.answered) ? 0 : 1,
    pickTarget: (s) => {
      const trains = s.trains.filter((train) => !train.toDepot && train.depotMovement === null &&
        (s.line!.loop || (train.nextStopIdx > 0 && train.nextStopIdx < s.stations.length - 1)))
      if (!trains.length) return null
      const train = trains[Math.floor(Math.random() * trains.length)]
      return { stationIdx: train.nextStopIdx, dir: train.dir }
    },
    makeDesc: (t, s) => `${stationName(s, t.stationIdx!)}站${t.dir === 0 ? '下行' : '上行'}出站信号自动控制失效。请联系抢修，期间通过“开放一次”人工组织发车。`,
    options: [],
  },
  {
    id: 'sickPassenger', title: '乘客身体不适', kind: 'train', level: 'minor', severity: 'warn',
    timeoutMin: 0, timeoutPenalty: 0, weight: () => 0.9,
    pickTarget: (s) => pickRandomTrain(s, false),
    makeDesc: (t, s) => `${trainLabel(s, t.trainId!)}有乘客身体不适，站务已安排接应，列车自动多停约1分钟，无需调度处置。`,
    options: [],
    autoApply: (s, e) => {
      const t = s.trains.find((x) => x.id === e.target.trainId)
      if (!t) return
      if (t.state === 'dwell' && t.dwellTotal > 0) {
        t.dwellT += MEDICAL_DWELL
        t.dwellTotal += MEDICAL_DWELL
      } else t.medicalStop = true
      t.statusNote = '乘客接应，自动多停约1分钟'
    },
  },
  {
    id: 'flood', title: '区间局部积水', kind: 'section', severity: 'danger',
    timeoutMin: 3, timeoutPenalty: 12, workMinutes: [4, 8], weight: () => 0.15,
    pickTarget: pickRandomSection,
    makeDesc: (t, s) => `${sectionName(s, t.sectionIdx!)}区间发现局部积水，已施加25km/h临时限速。请联系巡检排水，收到完成反馈后解除限速。`,
    options: [],
  },
  {
    id: 'breakdown', title: '列车故障停车', kind: 'train', severity: 'critical',
    timeoutMin: 3, timeoutPenalty: 16, workMinutes: [2, 4], weight: () => 0.25,
    pickTarget: (s) => pickRandomTrain(s, true),
    makeDesc: (t, s) => `${trainLabel(s, t.trainId!)}牵引设备异常，已紧急扣停。请联系司机应急复位，收到反馈后放行，或安排低速清客回库。`,
    options: [],
  },
  {
    id: 'trackForeign', title: '异物侵限', kind: 'section', severity: 'critical',
    timeoutMin: 3, timeoutPenalty: 16, workMinutes: [2, 4], weight: () => 0.2,
    pickTarget: pickRandomSection,
    makeDesc: (t, s) => `${sectionName(s, t.sectionIdx!)}区间报告异物，已关闭入口出站信号并扣停区间列车。请联系清障，确认完成后恢复信号及列车。`,
    options: [],
  },
  {
    id: 'powerFault', title: '接触网失电', kind: 'section', severity: 'critical',
    timeoutMin: 3, timeoutPenalty: 14, workMinutes: [2, 5], weight: () => 0.15,
    pickTarget: pickRandomSection,
    makeDesc: (t, s) => `${sectionName(s, t.sectionIdx!)}区间短时失电，入口信号已关闭，区间列车扣停。请联系供电应急恢复，再逐步恢复行车。`,
    options: [],
  },
  {
    id: 'fireAlarm', title: '站台烟雾报警', kind: 'station', severity: 'danger',
    timeoutMin: 3, timeoutPenalty: 10, workMinutes: [1, 3], weight: () => 0.3,
    pickTarget: (s) => ({ stationIdx: 1 + Math.floor(Math.random() * (s.stations.length - 2)) }),
    makeDesc: (t, s) => `${stationName(s, t.stationIdx!)}站触发烟雾报警，已实施整站跳停。请通知站务核查，确认安全后取消跳停。`,
    options: [],
  },
  {
    id: 'passengerFall', title: '乘客跌落站台', kind: 'station', severity: 'critical',
    timeoutMin: 2, timeoutPenalty: 25, workMinutes: [1, 3], weight: () => 0.03,
    pickTarget: pickAnyStation,
    makeDesc: (t, s) => `${stationName(s, t.stationIdx!)}站报告乘客跌落，已关闭入站信号并紧急扣停接近列车。请通知站务救援，确认线路清空后恢复行车。`,
    options: [],
  },
]

export function removeTrain(s: GameState, id: string) {
  const idx = s.trains.findIndex((t) => t.id === id)
  if (idx >= 0) {
    cancelSignalRequests(s, id)
    s.trains.splice(idx, 1)
  }
}

export function addLog(s: GameState, text: string, kind: 'info' | 'warn' | 'danger' | 'ok') {
  s.log.push({ time: s.clock, text, kind })
  s.lastMsg = text
  if (s.log.length > 200) s.log.shift()
}
