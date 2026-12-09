import type {
  Action,
  DepotId,
  Dir,
  GameConfig,
  GameState,
  IncidentControl,
  LineGeometry,
  StationState,
  SignalRef,
  TrainState,
} from './types'
import {
  ALIGHT_BASE,
  ALIGHT_HUB,
  ALIGHT_RATE,
  ARRIVAL_DELAY_GRACE_SECONDS,
  BASE_DWELL,
  BLOCK_LEN,
  BOARD_RATE,
  BOARD_WINDOW,
  CROWD_HUB,
  CROWD_NORMAL,
  DEMAND_SCALE,
  DEPOT_APPROACH,
  EVENT_COOLDOWN_S,
  EVENT_INITIAL_DELAY,
  EMERGENCY_BRAKE_SAFETY_PENALTY,
  HUB_TRANSFERS,
  INTERCHANGE_DWELL,
  MAX_DWELL,
  MAX_EVENTS,
  MAX_SUBSTEP,
  MEDICAL_DWELL,
  SHIFT_END,
  SIGNAL_OVERRUN_SAFETY_PENALTY,
  SERVICE_GAP_INITIAL_PENALTY,
  SERVICE_GAP_PENALTY_PER_MINUTE,
  SKIP_DWELL,
  TERMINUS_DWELL,
  TIME_SCALE,
  transferCount,
} from './constants'
import { LINE_MAP } from './data'
import {
  demandFactor,
  dirSplit,
  effectiveDepotHeadwayMin,
  headwayMin,
  offPeakDemandScale,
  peakWindowAt,
  scenarioStartTime,
} from './scenarios'
import { EVENT_DEFS, addLog, removeTrain, targetLabel } from './events'
import type { EventDef, EventTarget, GameEvent } from './types'
import {
  canDispatchFromStation,
  cancelSignalRequests,
  closeOverrunSignals,
  createSignalSystem,
  setBlockSignalControlMode,
  setSignalControlMode,
  syncSignalSystem,
} from './signals'
import { atCurrentStation, departNow, dispatchReleaseAtStation, stepTrain } from './train'
import { stationStopPosition } from './geometry'
import { defaultPeakTurnbackStation, sectionBlockCounts } from './infrastructure'
import { signalFailureAt, signalRepairComplete } from './signalFailure'
import { cancelIncidentControl, initializeIncident, startIncidentWork, stepIncident } from './incidents'
import {
  beginTurnback,
  cancelTurnbackPlan,
  createTurnbackFacilities,
  operateTurnbackRoute,
  stepTurnbacks,
  turnbackFacility,
} from './turnbacks'
import {
  alignShortTurnDispatchClock,
  assignServicePlan,
  computeNextDepotDispatchClock,
  depotHasPendingOriginTrain,
  depotServiceHeadwayMin,
  initialDepotFleetCounts,
  planDepotTrain,
  plannedArrivalAt,
  plannedFleetRequirements,
  previewDepotDispatch,
  rebaseOriginServicePlan,
  selectScheduledTurnback,
  sectionHeadwayMin,
  shortTurnDirAndTarget,
} from './servicePlan'
import { seedOpeningService } from './opening'

const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v))
const rnd = (a: number, b: number) => a + Math.random() * (b - a)

export function buildGeo(lineId: string): LineGeometry {
  const line = LINE_MAP.get(lineId)!
  const n = line.stations.length
  const sectionBlocks = sectionBlockCounts(line)
  const km: number[] = [0]
  for (let i = 0; i < n - 1; i++) km.push(km[i] + sectionBlocks[i] * BLOCK_LEN)
  const total = line.loop
    ? km[n - 1] + sectionBlocks[n - 1] * BLOCK_LEN
    : km[n - 1]
  return { km, total, blockCount: sectionBlocks.reduce((sum, count) => sum + count, 0), sectionBlocks }
}

function makeStation(): StationState {
  return {
    wait: [0, 0],
    queuedWaitMinutes: [0, 0],
    boardTotal: 0,
    waitTotal: 0,
    lastArrival: [-1, -1],
    lastPlannedArrival: [-1, -1],
    lastHeadway: [null, null],
    flowLimitUntil: 0,
    skipUntil: 0,
    medStopUntil: 0,
  }
}

function stationWeight(s: GameState, i: number): number {
  const tr = s.line!.stations[i].tr
  const cnt = transferCount(tr)
  if (cnt >= HUB_TRANSFERS) return 5.5
  if (cnt >= 2) return 5.2
  if (cnt >= 1) return 2.6
  if (!s.line!.loop && (i === 0 || i === s.line!.stations.length - 1)) return 1.8
  return 1
}

function crowdThreshold(s: GameState, i: number): number {
  return s.line!.stations[i].tr.length >= HUB_TRANSFERS ? CROWD_HUB : CROWD_NORMAL
}

function stationDemandRates(s: GameState, stationIdx: number): [number, number] {
  const df = demandFactor(s.cfg!.scenarioId, s.clock)
  const fCenter = dirSplit(s.cfg!.scenarioId, s.clock)
  const centerIdx = Math.floor(s.line!.stations.length / 2)
  const scale = (s.line!.cap / 1860) * DEMAND_SCALE
  const transfers = transferCount(s.line!.stations[stationIdx].tr)
  const isOffPeak = headwayMin(s.cfg!.scenarioId, s.clock) > 4
  const offPeakScale = offPeakDemandScale(transfers, isOffPeak)
  const base = stationWeight(s, stationIdx) * scale * df * offPeakScale
  // 环线内外圈同时运营，总客流在两个方向间分配。
  if (s.line!.loop) return [base * fCenter, base * (1 - fCenter)]
  const towardCenter: Dir = stationIdx < centerIdx ? 0 : 1
  const rates: [number, number] =
    towardCenter === 0
      ? [base * fCenter, base * (1 - fCenter)]
      : [base * (1 - fCenter), base * fCenter]
  // 终点站只产生离开终点方向的起点客流，反向没有候车乘客。
  if (!s.line!.loop) {
    if (stationIdx === 0) return [rates[0], 0]
    if (stationIdx === s.line!.stations.length - 1) return [0, rates[1]]
  }
  return rates
}

// 各站在该方向最早一班预计到达前 20 分钟开站。多点首班时取会经过该站的最早一班。
function computeDemandOpenAt(s: GameState): [number, number][] {
  return s.stations.map((_, i) => ([0, 1] as Dir[]).map((dir) => {
    let earliest: number | null = null
    for (const train of s.trains) {
      if (train.dir !== dir || train.toDepot || train.state === 'out') continue
      const arrival = plannedArrivalAt(train, i)
      if (arrival === null) continue
      if (earliest === null || arrival < earliest) earliest = arrival
    }
    return (earliest ?? s.clock) - 20 * 60
  }) as [number, number])
}

export function initGame(cfg: GameConfig): GameState {
  const line = LINE_MAP.get(cfg.lineId)!
  const geo = buildGeo(cfg.lineId)
  const n = line.stations.length
  const t0 = scenarioStartTime(cfg.scenarioId)
  const s: GameState = {
    phase: 'playing',
    cfg,
    line,
    geo,
    signals: createSignalSystem(geo, n, !!line.loop),
    turnbacks: [],
    time: t0,
    clock: t0,
    endAt: SHIFT_END,
    paused: false,
    speed: 1,
    headwayStrategy: 'default',
    dirCruise: [null, null],
    trains: [],
    stations: Array.from({ length: n }, makeStation),
    demandOpenAt: [],
    slowZones: [],
    events: [],
    eventSeq: 0,
    eventLog: [],
    log: [],
    logSeq: 0,
    stats: {
      arrivals: 0,
      punctual: 0,
      satisfaction: 90,
      safety: 100,
      effSum: 0,
      effCount: 0,
      nearMiss: 0,
      resolved: 0,
      missed: 0,
      boardTotal: 0,
      waitTotal: 0,
    },
    fleet: { active: 0, spare: 0, max: 0 },
    depots: [
      {
        id: 0, stationIdx: 0, dispatchStrategy: 'default', ready: [], repairs: [],
        nextDispatchAt: t0 + 60, peakShortTurnActive: false, nextDepartureShortTurn: false,
      },
      {
        id: 1, stationIdx: n - 1, dispatchStrategy: 'default', ready: [], repairs: [],
        nextDispatchAt: t0 + 60, peakShortTurnActive: false, nextDepartureShortTurn: false,
      },
    ],
    nextDep: [t0 + 60, t0 + 60],
    dispatchQueue: [0, 0],
    lastDepartureSent: [false, false],
    seq: 1,
    modal: null,
    eventCooldownUntil: t0 + EVENT_INITIAL_DELAY,
    lastNearMiss: 0,
    grade: '',
    score: 0,
    lastMsg: '',
  }
  s.turnbacks = createTurnbackFacilities(s)

  // 各线路直接配置运营与备用车辆数量，小交路线路按两端及区间周转比例分配两库初始车底。
  s.fleet.max = line.fleet.service
  const [count0, count1] = initialDepotFleetCounts(s)
  for (let i = 0; i < count0; i++) s.depots[0].ready.push({ num: s.seq++ })
  for (let i = 0; i < count1; i++) s.depots[1].ready.push({ num: s.seq++ })

  // 各班次都从同一张 5:20 运行图布车，再快进到该班次的开始时刻。
  seedOpeningService(s)
  s.demandOpenAt = computeDemandOpenAt(s)
  s.firstServiceExpectedAt = s.demandOpenAt.map(([first, second]) => [
    Math.max(s.clock, first + 20 * 60), Math.max(s.clock, second + 20 * 60),
  ])
  syncFleet(s)
  syncSignalSystem(s)

  const firstTrainWaiting = s.trains.some((train) =>
    train.state === 'dwell' && train.servicePlan?.started === false && (train.servicePlan.departureAt ?? 0) > s.clock)
  addLog(
    s,
    firstTrainWaiting
      ? `值乘开始：${line.name}，首班车已停在起始站，到点发车，祝调度顺利`
      : s.trains.length > 2
        ? `值乘开始：${line.name}，已按运行图布置在线列车，祝调度顺利`
        : `值乘开始：${line.name}，两端起始站已备车，将按目标间隔陆续上线，祝调度顺利`,
    'info',
  )
  return s
}

function syncFleet(s: GameState) {
  s.fleet.active = s.trains.filter((t) => t.state !== 'out').length
  s.fleet.spare = s.depots.reduce(
    (total, depot) => total + depot.ready.filter((vehicle) => (vehicle.readyAt ?? 0) <= s.time).length,
    0,
  )
}

function repairDuration(t: TrainState): number {
  switch (t.fault?.kind) {
    case 'door':
      return 25 * 60
    case 'power':
      return 35 * 60
    case 'breakdown':
      return 45 * 60
    case 'derail_risk':
      return 60 * 60
    default:
      return 30 * 60
  }
}

function returnDepotFor(t: TrainState): DepotId {
  return t.dir === 0 ? 1 : 0
}

function depotStation(s: GameState, depotId: DepotId): number {
  return s.depots[depotId].stationIdx
}

export function depotTurnaroundDuration(): number {
  const minutes = Math.random() < 0.9 ? 2.5 + Math.random() : 12 + Math.random() * 6
  return minutes * 60 / TIME_SCALE
}

function stowTrainAtDepot(s: GameState, t: TrainState) {
  const depotId = t.returnDepot ?? returnDepotFor(t)
  const depot = s.depots[depotId]
  const plannedCycle = t.plannedCycle && t.returnReason !== 'manual'
  if (t.fault) {
    const readyAt = s.time + repairDuration(t)
    depot.repairs.push({ num: t.num, repairLabel: t.fault.label, readyAt, plannedCycle })
    addLog(s, `${t.num}号列车已入${s.line!.stations[depot.stationIdx].name}车库检修`, 'warn')
  } else {
    depot.ready.push({ num: t.num, readyAt: s.time + depotTurnaroundDuration(), plannedCycle })
    addLog(s, `${t.num}号列车已回${s.line!.stations[depot.stationIdx].name}车库待命`, 'info')
  }
  cancelSignalRequests(s, t.id)
  removeTrain(s, t.id)
  syncFleet(s)
}

function enterDepot(s: GameState, t: TrainState) {
  t.speed = 0
  t.depotMovement = null
  stowTrainAtDepot(s, t)
}

function beginReturnToDepot(
  s: GameState,
  t: TrainState,
  reason: 'manual' | 'fault' | 'service',
) {
  if (t.toDepot) return
  t.hold = 'none'
  t.heldUntil = 0
  t.servicePending = false
  t.doorsOpenWhileWaiting = false
  if (t.fault && t.fault.vmax === 0) t.fault.vmax = 5
  t.toDepot = true
  t.returnDepot = returnDepotFor(t)
  t.returnReason = reason
  const label = reason === 'fault' ? '故障清客回库' : reason === 'service' ? '末班清客回库' : '清客回库'
  const atStation = t.state === 'dwell' || (t.state === 'held' && atCurrentStation(s, t))
  if (atStation) {
    t.pax = 0
    t.returnCleared = true
    t.state = 'dwell'
    t.dwellT = Math.min(Math.max(t.dwellT, 0), 15)
    t.dwellTotal = Math.max(t.dwellTotal, t.dwellT)
    t.statusNote = label
    // 若清客站恰好是归宿车库所在站，清客完毕后直接驶入车库（环线收班时常见）。
    if (t.stopIdx === depotStation(s, t.returnDepot!)) {
      t.depotMovement = 'inbound'
      t.statusNote = reason === 'fault' ? '故障清客完毕，驶入车库' : '清客完毕，驶入车库'
    }
  } else {
    if (t.state === 'held') {
      t.state = 'run'
      t.departAt = s.clock
    }
    t.statusNote = `下一站${label}`
  }
}

function stepDepots(s: GameState) {
  for (const depot of s.depots) {
    for (let i = depot.repairs.length - 1; i >= 0; i--) {
      const vehicle = depot.repairs[i]
      if ((vehicle.readyAt ?? Infinity) > s.time) continue
      depot.repairs.splice(i, 1)
      depot.ready.push({ num: vehicle.num, plannedCycle: vehicle.plannedCycle })
      addLog(s, `${vehicle.num}号列车检修完成，${s.line!.stations[depot.stationIdx].name}车库待命`, 'ok')
    }
  }
  syncFleet(s)
}

function zoneLimitAt(s: GameState, pos: number): number | null {
  let lim: number | null = null
  for (const z of s.slowZones) {
    if (s.time > z.until) continue
    if (pos >= z.a && pos <= z.b) lim = lim === null ? z.limit : Math.min(lim, z.limit)
  }
  return lim
}

function stepSlowZones(s: GameState) {
  for (let i = s.slowZones.length - 1; i >= 0; i--) {
    if (s.time > s.slowZones[i].until) s.slowZones.splice(i, 1)
  }
}

function boardPassengers(s: GameState, t: TrainState, stationIdx: number, dir: Dir, seconds: number) {
  const st = s.stations[stationIdx]
  const rate = BOARD_RATE / (t.fault?.dwellMult ?? 1)
  t.boardingCredit += rate * seconds
  const board = Math.max(0, Math.min(Math.floor(st.wait[dir]), t.cap - t.pax, Math.floor(t.boardingCredit)))
  const waited = st.wait[dir] > 0 ? st.queuedWaitMinutes[dir] * board / st.wait[dir] : 0
  st.queuedWaitMinutes[dir] = Math.max(0, st.queuedWaitMinutes[dir] - waited)
  st.wait[dir] -= board
  st.waitTotal += waited
  s.stats.waitTotal += waited
  st.boardTotal += board
  s.stats.boardTotal += board
  t.pax += board
  t.lastBoard += board
  // 未使用的整人吞吐量不能留到下一步集中放行，只保留小数余量。
  t.boardingCredit -= Math.floor(t.boardingCredit)
}

function recordStationArrival(s: GameState, t: TrainState, i: number) {
  const st = s.stations[i]
  const prev = st.lastArrival[t.dir]
  const planAt = plannedArrivalAt(t, i)
  const previousPlanAt = st.lastPlannedArrival[t.dir]
  const delaySeconds = planAt !== null
    ? s.clock - planAt
    : prev > 0 ? (s.time - prev) * TIME_SCALE - sectionHeadwayMin(s, i, t.dir) * 60 : 0
  if (delaySeconds > ARRIVAL_DELAY_GRACE_SECONDS) {
    s.stats.satisfaction = Math.max(0, s.stats.satisfaction - Math.min(4, (delaySeconds - ARRIVAL_DELAY_GRACE_SECONDS) / 120))
  }
  if (prev > 0) {
    const gapMin = (s.time - prev) * TIME_SCALE / 60
    st.lastHeadway[t.dir] = gapMin
    s.stats.arrivals++
    const h = planAt !== null && previousPlanAt >= 0 && planAt > previousPlanAt
      ? (planAt - previousPlanAt) / 60
      : t.servicePlan?.headways[i] ?? effectiveDepotHeadwayMin(s, t.dir)
    const tolerance = Math.max(0.75, h * 0.2)
    t.delayMin = planAt === null ? Math.max(0, gapMin - h) : Math.max(0, (s.clock - planAt) / 60)
    if (planAt === null ? Math.abs(gapMin - h) <= tolerance : Math.abs(s.clock - planAt) / 60 <= tolerance) s.stats.punctual++
    if (demandFactor(s.cfg!.scenarioId, s.clock) > 0.55) {
      s.stats.effSum += clamp(1 - Math.abs(gapMin - h) / h, 0, 1)
      s.stats.effCount++
    }
  }
  st.lastArrival[t.dir] = s.time
  if (planAt !== null) st.lastPlannedArrival[t.dir] = planAt
}

function arrive(s: GameState, t: TrainState) {
  const i = t.nextStopIdx
  const st = s.stations[i]
  const arrivedFromDepot = t.depotMovement === 'outbound'

  t.pos = stationStopPosition(s, i, t.dir)
  // 到标必须先完全停车，再进入开门/停站状态。
  t.speed = 0
  t.stopIdx = i
  t.lastArrival = s.time
  t.boardingCredit = 0
  t.lastBoard = 0
  t.lastAlight = 0
  t.doorsOpenWhileWaiting = false
  if (arrivedFromDepot) {
    t.depotMovement = null
  }

  if (t.toDepot && t.returnCleared && i === depotStation(s, t.returnDepot!)) {
    t.depotMovement = 'inbound'
    t.state = 'dwell'
    t.dwellT = 15
    t.dwellTotal = 15
    t.statusNote = '清客完毕，准备驶入车库'
    return
  }

  if (t.toDepot && t.returnCleared) {
    t.statusNote = '空车回库'
    leaveStation(s, t)
    return
  }

  if (t.toDepot) {
    t.pax = 0
    t.returnCleared = true
    t.state = 'dwell'
    t.dwellT = 15
    t.dwellTotal = 15
    t.statusNote = t.returnReason === 'fault' ? '故障清客，回库检修' : '清客后回库'
    // 若清客站即返库站，清客完毕后直接驶入车库，不必绕行整条线。
    if (i === depotStation(s, t.returnDepot!)) {
      t.depotMovement = 'inbound'
      t.statusNote = t.returnReason === 'fault' ? '故障清客完毕，驶入车库' : '清客完毕，驶入车库'
    }
    addLog(s, `${t.num}号列车已在${s.line!.stations[i].name}清客，空车回库`, 'info')
    return
  }

  const isTerminus = !s.line!.loop && (i === 0 || i === s.line!.stations.length - 1)
  if (!isTerminus && t.hold !== 'none') {
    t.servicePending = true
    t.state = 'held'
    t.statusNote = '调度扣停，等待乘降'
    return
  }
  t.servicePending = false
  const serviceDir = t.dir
  recordStationArrival(s, t, i)

  if (!isTerminus && t.turnbackAt === i && t.turnbackPhase === null) {
    t.lastAlight = t.pax
    beginTurnback(s, t, i)
    addLog(s, `${t.num}号列车在${s.line!.stations[i].name}清客，申请进入折返存放线`, 'info')
    return
  }

  if (isTerminus && !arrivedFromDepot) {
    t.shortTurnCycleTarget = null
    // 线路终点清客后进入本端车库，由车库按运行图接续发车。
    t.lastAlight = t.pax
    t.pax = 0
    t.toDepot = true
    t.returnDepot = i === 0 ? 0 : 1
    t.returnCleared = true
    t.returnReason = t.fault ? 'fault' : 'service'
    t.depotMovement = 'inbound'
    t.state = 'dwell'
    t.dwellT = TERMINUS_DWELL
    t.dwellTotal = TERMINUS_DWELL
    t.statusNote = t.fault ? '故障终到清客，准备回库检修' : s.clock >= s.endAt ? '末班终到清客，准备回库' : '终到清客，准备回库'
    addLog(s, `${t.num}号列车在${s.line!.stations[i].name}终点清客，准备回库`, 'info')
    return
  }

  const skipNow = !isTerminus && (t.skip || st.skipUntil > s.time)
  t.skip = false

  if (skipNow) {
    t.state = 'dwell'
    t.dwellT = SKIP_DWELL
    t.dwellTotal = SKIP_DWELL
  } else {
    const hub = transferCount(s.line!.stations[i].tr) >= HUB_TRANSFERS
    const alight = isTerminus ? t.pax : Math.round(t.pax * (hub ? ALIGHT_HUB : ALIGHT_BASE))
    t.pax = Math.max(0, t.pax - alight)
    t.lastAlight = alight
    // 到站只规划停站时间；实际乘客在后续开门时间内按吞吐率上车。
    const board = Math.min(st.wait[serviceDir], t.cap - t.pax, BOARD_WINDOW * BOARD_RATE)

    if (t.fault?.clearAtNext) {
      beginReturnToDepot(s, t, 'fault')
      t.pax = 0
      t.returnCleared = true
      // 清客后必须真正进入停站状态，否则列车会停留在到站位置并阻挡自身进站信号。
      t.state = 'dwell'
      t.statusNote = '故障清客，回库检修'
      t.dwellT = 15
      t.dwellTotal = 15
      addLog(s, `${t.num}号列车已清客，回库检修`, 'warn')
      return
    }
    if (t.fault?.kind === 'door' && !s.line!.loop && (i === 0 || i === s.line!.stations.length - 1)) {
      beginReturnToDepot(s, t, 'fault')
      t.pax = 0
      t.returnCleared = true
      t.state = 'dwell'
      t.statusNote = '终点清客，回库检修'
      t.dwellT = 15
      t.dwellTotal = 15
      addLog(s, `${t.num}号列车抵达终点，回库检修`, 'warn')
      return
    }

    // 停站时长：终点站与普通站相同，换乘站更长。
    const baseDwell = isTerminus
      ? TERMINUS_DWELL
      : transferCount(s.line!.stations[i].tr) >= 1
        ? INTERCHANGE_DWELL
        : BASE_DWELL
    // 多扇车门并行乘降；人数决定所需吞吐时间，而不是逐人串行累加。
    const passengerDwell = Math.max(alight / ALIGHT_RATE, board / BOARD_RATE) / 0.65
    let dwell = Math.min(MAX_DWELL, Math.max(baseDwell, passengerDwell))
    if (t.fault) dwell *= t.fault.dwellMult
    // 普通事件（如乘客身体不适）只让该车多停一小段时间，之后自动恢复运行。
    const medicalStop = t.medicalStop
    if (medicalStop) {
      dwell += MEDICAL_DWELL
      t.medicalStop = false
    }
    t.state = 'dwell'
    t.dwellT = dwell
    t.dwellTotal = t.dwellT
    if (arrivedFromDepot) {
      rebaseOriginServicePlan(s, t, s.clock + dwell, dwell)
      st.lastPlannedArrival[t.dir] = s.clock
    }
    t.statusNote =
      t.fault?.kind === 'door'
        ? '车门故障处置'
        : medicalStop
          ? '医疗救助停站'
          : '正常乘降'
  }
}

function advanceStop(s: GameState, t: TrainState) {
  if (s.line!.loop) {
    const n = s.line!.stations.length
    t.nextStopIdx = (t.stopIdx + (t.dir === 0 ? 1 : -1) + n) % n
    return
  }
  const n = s.line!.stations.length
  if (t.stopIdx === 0) {
    t.dir = 0
    t.nextStopIdx = 1
  } else if (t.stopIdx === n - 1) {
    t.dir = 1
    t.nextStopIdx = n - 2
  } else {
    t.nextStopIdx = t.dir === 0 ? t.stopIdx + 1 : t.stopIdx - 1
  }
}

function leaveStation(s: GameState, t: TrainState) {
  if (t.depotMovement === 'inbound') {
    t.state = 'run'
    t.speed = 0
    t.statusNote = '终到列车驶入车库'
    return
  }
  if (s.line!.loop && t.servicePlan?.started && t.stopIdx === t.servicePlan.originIdx) {
    assignServicePlan(s, t, t.stopIdx, s.clock, 'loop')
  }
  const plan = t.servicePlan
  const startingTrip = plan && t.stopIdx === plan.originIdx && !plan.started
  if (startingTrip) plan.started = true
  t.doorsOpenWhileWaiting = false
  const depot = s.depots[t.dir]
  if (!t.toDepot && t.stopIdx === depot.stationIdx) {
    depot.lastServiceDepartureAt = s.time
    // 在站台接续或循环经过始发站的列车已提供班次，车库按实际间隔补车。
    if (!startingTrip || plan.trip > 1) {
      depot.lastDispatchAt = s.time
      scheduleNextDepotDispatch(s, t.dir, s.time)
    }
  }
  advanceStop(s, t)
  t.state = 'run'
  t.departAt = s.clock
  t.statusNote = t.overrideEnabled
    ? `超驰控制 ${Math.round(t.overrideSpeed * 3.6)}km/h${t.overrideSignals ? '，允许越过红灯' : ''}`
    : t.toDepot
      ? '空车回库'
      : t.fault
        ? '故障限速运行'
        : '正常运行'
}

// 跳停、空车回库列车不停站通过；仅回库车在终点站的到库作业需要停车。
function shouldPassStation(s: GameState, t: TrainState): boolean {
  if (t.toDepot) {
    if (!t.returnCleared) return false
    return t.nextStopIdx !== depotStation(s, t.returnDepot!)
  }
  if (
    !s.line!.loop &&
    (t.nextStopIdx === 0 || t.nextStopIdx === s.line!.stations.length - 1)
  ) {
    return false
  }
  const expressSkip = !!t.expressStops && !t.expressStops.includes(t.nextStopIdx)
  return t.skip || expressSkip || s.stations[t.nextStopIdx].skipUntil > s.time
}

function passStation(s: GameState, t: TrainState) {
  const i = t.nextStopIdx
  t.stopIdx = i
  t.skip = false
  advanceStop(s, t)
  t.state = 'run'
  t.departAt = s.clock
  t.statusNote = t.overrideEnabled
    ? `超驰控制 ${Math.round(t.overrideSpeed * 3.6)}km/h${t.overrideSignals ? '，允许越过红灯' : ''}`
    : t.toDepot
      ? '空车回库'
      : t.expressStops
        ? '大站车跳停通过'
        : '跳停通过'
}

function activateEmergencyStop(s: GameState, t: TrainState, aheadTrainNum?: number, signalRisk = false) {
  if (t.emergencyStop || t.state === 'out' || t.state === 'turnback') return
  t.emergencyStop = true
  t.emergencyPassedSignals = []
  s.stats.safety = Math.max(0, s.stats.safety - EMERGENCY_BRAKE_SAFETY_PENALTY)
  const penalty = t.pax > 0 ? 4 : 2
  s.stats.satisfaction = Math.max(0, s.stats.satisfaction - penalty)
  const alreadyStopped = t.state !== 'run' || t.speed <= 1e-6
  if (alreadyStopped) {
    t.speed = 0
    t.state = 'held'
    t.statusNote = aheadTrainNum !== undefined
      ? `前方目视风险（#${aheadTrainNum}），已停稳，待解除`
      : '紧急停车，待解除'
  } else {
    t.statusNote = aheadTrainNum !== undefined
      ? `前方目视风险（#${aheadTrainNum}），紧急制动中`
      : signalRisk ? '前方信号红灯，紧急制动中' : '紧急制动中'
  }
  addLog(
    s,
    aheadTrainNum !== undefined
      ? `${t.num}号列车前方信号开放，目视到#${aheadTrainNum}列车触发紧急停车`
      : signalRisk ? `${t.num}号列车前方信号突变红灯，触发紧急制动` : `${t.num}号列车触发紧急停车`,
    aheadTrainNum !== undefined || signalRisk ? 'danger' : 'warn',
  )
}

function signalLabel(s: GameState, signal: SignalRef): string {
  if (signal.type !== 'block') {
    return `${s.line!.stations[signal.stationIdx].name}${signal.type === 'entry' ? '入站' : '出站'}信号`
  }
  const start = s.line!.stations[signal.sectionIdx].name
  const end = s.line!.stations[(signal.sectionIdx + 1) % s.stations.length].name
  const number = signal.dir === 0 ? signal.boundaryIdx + 1 : s.geo!.sectionBlocks[signal.sectionIdx] - signal.boundaryIdx - 1
  return `${start}—${end}区间第${number}架信号`
}

function signalOverrun(s: GameState, train: TrainState, signal: SignalRef) {
  const protectedSignals = closeOverrunSignals(s, signal)
  takeOverControls(s, (control) => control.kind === 'signal' && protectedSignals.some((ref) =>
    ref.type !== 'block' && ref.type === control.signalType && ref.stationIdx === control.stationIdx && ref.dir === control.dir,
  ))
  s.stats.safety = Math.max(0, s.stats.safety - SIGNAL_OVERRUN_SAFETY_PENALTY)
  const label = signalLabel(s, signal)
  const event: GameEvent = {
    id: `ev${s.eventSeq++}`,
    defId: 'signalEmergency',
    title: '信号越灯紧急事件',
    desc: `${train.num}号列车在${train.dir === 0 ? '下行' : '上行'}越过${label}；已将${protectedSignals.map((ref) => signalLabel(s, ref)).join('、')}设为常闭。`,
    target: { trainId: train.id },
    timeoutAt: s.time,
    answered: true,
    level: 'major',
  }
  recordEvent(s, event, '请在对应信号逐个手动恢复')
  addLog(s, `${train.num}号列车越过${label}，相邻信号已常闭`, 'danger')
}

function trainOperations(s: GameState) {
  return {
    arrive: (train: TrainState) => arrive(s, train),
    leaveStation: (train: TrainState) => leaveStation(s, train),
    passStation: (train: TrainState) => passStation(s, train),
    advanceEmergencyPass: (train: TrainState) => {
      train.stopIdx = train.nextStopIdx
      advanceStop(s, train)
    },
    enterDepot: (train: TrainState) => enterDepot(s, train),
    shouldPassStation: (train: TrainState) => shouldPassStation(s, train),
    zoneLimitAt: (pos: number) => zoneLimitAt(s, pos),
    triggerEmergencyStop: (train: TrainState, aheadTrainNum?: number, signalRisk?: boolean) =>
      activateEmergencyStop(s, train, aheadTrainNum, signalRisk),
    signalOverrun: (train: TrainState, signal: SignalRef) => signalOverrun(s, train, signal),
    addLog: (text: string, kind: 'info' | 'warn' | 'danger' | 'ok') => addLog(s, text, kind),
  }
}

function trainWillServeStation(s: GameState, stationIdx: number, dir: Dir): boolean {
  if (s.clock <= s.endAt) return true
  if ((dir === 0 && !s.lastDepartureSent[0]) || (dir === 1 && !s.lastDepartureSent[1])) {
    return true
  }
  const stationPos = s.geo!.km[stationIdx]
  return s.trains.some((train) => {
    if (
      train.state === 'out' ||
      train.toDepot ||
      train.depotMovement === 'inbound' ||
      train.dir !== dir
    ) {
      return false
    }
    if (s.line!.loop) return true
    return dir === 0 ? train.pos <= stationPos + 0.6 : train.pos >= stationPos - 0.6
  })
}

function boardOpenTrain(s: GameState, stationIdx: number, dir: Dir, dt: number) {
  const train = s.trains.find(
    (candidate) =>
      candidate.state === 'dwell' &&
      candidate.depotMovement === null &&
      !candidate.toDepot &&
      candidate.hold === 'none' &&
      candidate.stopIdx === stationIdx &&
      candidate.dir === dir &&
      candidate.dwellTotal > 0 &&
      (candidate.doorsOpenWhileWaiting || candidate.dwellT > candidate.dwellTotal * 0.35),
  )
  if (!train) return
  const openSeconds = train.doorsOpenWhileWaiting ? dt * TIME_SCALE : Math.min(dt * TIME_SCALE, train.dwellT - train.dwellTotal * 0.35)
  boardPassengers(s, train, stationIdx, dir, openSeconds)
}

function stepDemand(s: GameState, dt: number) {
  for (let i = 0; i < s.stations.length; i++) {
    const st = s.stations[i]
    const [rate0, rate1] = stationDemandRates(s, i)
    const openAt = s.demandOpenAt[i] ?? [-Infinity, -Infinity]
    let f = 1
    if (st.flowLimitUntil > s.time) f = 0.4
    for (const dir of [0, 1] as Dir[]) {
      // 车站尚未到开站时间（首班车到达前 20 分钟）时不产生候车乘客。
      if (s.clock < openAt[dir]) {
        st.wait[dir] = 0
        st.queuedWaitMinutes[dir] = 0
        continue
      }
      if (!trainWillServeStation(s, i, dir)) {
        st.wait[dir] = 0
        st.queuedWaitMinutes[dir] = 0
        continue
      }
      const rate = dir === 0 ? rate0 : rate1
      // 客流量按游戏时钟折算，与游戏分钟制的发车间隔、停站时长同单位。
      const minutes = dt * TIME_SCALE / 60
      const incoming = rate * f * minutes
      st.queuedWaitMinutes[dir] += (st.wait[dir] + incoming / 2) * minutes
      st.wait[dir] += incoming
      boardOpenTrain(s, i, dir, dt)
    }
  }
}

function depotDepartureClear(s: GameState, depotId: DepotId): boolean {
  const dir: Dir = depotId === 0 ? 0 : 1
  return !s.trains.some((train) => train.state !== 'out' && train.depotMovement === 'outbound' && train.originDepot === depotId) &&
    canDispatchFromStation(s, s.depots[depotId].stationIdx, dir)
}

function scheduledTurnbackForDeparture(s: GameState, depotId: DepotId): number | null {
  return selectScheduledTurnback(s, depotId)
}

function scheduleNextDepotDispatch(s: GameState, depotId: DepotId, lastDispatchReal: number): number {
  const lastClock = s.clock + (lastDispatchReal - s.time) * TIME_SCALE
  const pair = shortTurnDirAndTarget(s)
  const nominalClock = computeNextDepotDispatchClock(
    s,
    depotId,
    lastClock,
    pair ? s.depots[pair.dir].shortReturnSlots : undefined,
  )
  const depot = s.depots[depotId]
  const nextClock = alignShortTurnDispatchClock(s, depotId, lastClock, nominalClock,
    !!depot.lastDispatchWasShort, (depot.plannedShortRemaining ?? 0) > 0)
  const nextReal = s.time + (nextClock - s.clock) / TIME_SCALE
  s.nextDep[depotId] = nextReal
  s.depots[depotId].nextDispatchAt = nextReal
  return nextReal
}

// 手动修改间隔时按新周转计划调整尚未投放的预算，不根据在线车辆数追车。
function updateFleetPlanForStrategy(s: GameState, previous: ReturnType<typeof plannedFleetRequirements>) {
  const next = plannedFleetRequirements(s)
  for (const depot of s.depots) {
    const oldFull = depot.plannedFullTarget ?? previous.full[depot.id]
    const oldShort = depot.plannedShortTarget ?? previous.short[depot.id]
    const fullIssued = Math.max(0, oldFull - (depot.plannedFullRemaining ?? 0))
    const shortIssued = Math.max(0, oldShort - (depot.plannedShortNewRemaining ?? 0))
    const fullTarget = Math.max(fullIssued, next.full[depot.id])
    const shortTarget = Math.max(shortIssued, next.short[depot.id])
    if (depot.plannedFullRemaining !== undefined) depot.plannedFullRemaining = fullTarget - fullIssued
    if (depot.plannedShortNewRemaining !== undefined) depot.plannedShortNewRemaining = shortTarget - shortIssued
    if (depot.plannedShortRemaining !== undefined && peakWindowAt(s.cfg!.scenarioId, s.clock)) {
      depot.plannedShortRemaining = Math.max(0, depot.plannedShortRemaining + shortTarget - oldShort)
    }
    depot.plannedFullTarget = fullTarget
    depot.plannedShortTarget = shortTarget
  }
}

function launchFromDepot(s: GameState, depotId: DepotId, manual = false): boolean {
  if (!depotDepartureClear(s, depotId)) return false
  const depot = s.depots[depotId]
  const choice = previewDepotDispatch(s, depotId, manual)
  if (!choice) return false
  const full = depot.plannedFullRemaining
  const short = depot.plannedShortRemaining
  const shortNew = depot.plannedShortNewRemaining ?? short ?? 0
  const existing = !!depot.ready[choice.vehicleIndex].plannedCycle
  let target: number | null
  if (!choice.useScheduledTurnback) {
    target = null
    depot.nextDepartureShortTurn = true
  } else {
    if (choice.forceNextShort) depot.nextDepartureShortTurn = true
    target = scheduledTurnbackForDeparture(s, depotId)
  }
  const [vehicle] = depot.ready.splice(choice.vehicleIndex, 1)
  spawnDir(s, depotId, vehicle.num, target, choice.planned)
  if (!existing && target === null && (full ?? 0) > 0) depot.plannedFullRemaining!--
  if (target !== null && (short ?? 0) > 0) depot.plannedShortRemaining!--
  if (!existing && target !== null && depot.plannedShortNewRemaining !== undefined && shortNew > 0) depot.plannedShortNewRemaining--
  depot.lastDispatchAt = s.time
  depot.lastDispatchWasShort = target !== null
  scheduleNextDepotDispatch(s, depotId, s.time)
  syncFleet(s)
  return true
}

function stepAutoDispatch(s: GameState) {
  // 环线单向循环，任一车库发出末班车后即可停止加开。两端车库的车辆会在运营中
  // 汇集到同一端，若仍强求两端各发一列，可能会让已经清空的线路无法收班。
  const finalDepartureSent = s.lastDepartureSent[0] && s.lastDepartureSent[1]
  if (s.clock > s.endAt && finalDepartureSent) {
    s.dispatchQueue = [0, 0]
    s.nextDep = [0, 0]
    s.depots[0].nextDispatchAt = 0
    s.depots[1].nextDispatchAt = 0
    return
  }
  for (const depotId of [0, 1] as DepotId[]) {
    const depot = s.depots[depotId]
    const window = peakWindowAt(s.cfg!.scenarioId, s.clock)
    if (window && depot.shortTurnWindowStart !== window.start && defaultPeakTurnbackStation(s.line!, depotId) !== null) {
      depot.shortTurnWindowStart = window.start
      depot.plannedShortRemaining = plannedFleetRequirements(s).short[depotId]
      depot.peakShortTurnActive = true
      depot.nextDepartureShortTurn = true
      depot.shortReturnSlots = []
      scheduleNextDepotDispatch(s, depotId, depot.lastDispatchAt ?? s.time)
    }
    const h = depotServiceHeadwayMin(s, depotId)
    if (s.clock >= s.endAt && !s.lastDepartureSent[depotId]) {
      if (depot.plannedFullRemaining !== undefined && depot.plannedShortRemaining !== undefined) {
        s.lastDepartureSent[depotId] = true
        s.nextDep[depotId] = 0
        depot.nextDispatchAt = 0
        continue
      }
      if (launchFromDepot(s, depotId)) {
        s.lastDepartureSent[depotId] = true
        s.nextDep[depotId] = 0
        depot.nextDispatchAt = 0
        addLog(s, `${s.line!.stations[depot.stationIdx].name}车库末班车发出`, 'info')
      } else {
        s.nextDep[depotId] = s.time + 1
        depot.nextDispatchAt = s.nextDep[depotId]
      }
      continue
    }
    if (s.clock >= s.endAt) continue
    depot.lastDispatchAt ??= s.nextDep[depotId] > 0
      ? s.nextDep[depotId] - h * 60 / TIME_SCALE : s.time
    const due = depot.nextDispatchAt > 0
      ? depot.nextDispatchAt
      : scheduleNextDepotDispatch(s, depotId, depot.lastDispatchAt)
    s.nextDep[depotId] = due
    depot.nextDispatchAt = due
    if (s.dispatchQueue[depotId] === 0 && (s.time + 1e-6 < due || depotHasPendingOriginTrain(s, depotId))) continue
    if (launchFromDepot(s, depotId, s.dispatchQueue[depotId] > 0)) {
      if (s.dispatchQueue[depotId] > 0) s.dispatchQueue[depotId]--
    }
  }
}

function stepEndOfService(s: GameState) {
  if (s.clock <= s.endAt) return
  for (const train of s.trains) {
    if (!s.line!.loop) {
      if (!train.emergencyStop && train.turnbackPhase === 'terminal') retireAtTerminal(s, train)
      continue
    }
    if (train.state === 'out' || train.state === 'turnback' || train.toDepot || train.depotMovement !== null || train.emergencyStop) continue
    beginReturnToDepot(s, train, 'service')
  }
}

export function retireAtTerminal(s: GameState, train: TrainState) {
  train.dir = train.stopIdx === 0 ? 1 : 0
  train.pos = stationStopPosition(s, train.stopIdx, train.dir)
  train.turnbackPhase = null
  train.turnbackAt = null
  train.turnbackReadyAt = 0
  train.scheduledShortTurn = false
  train.pax = 0
  train.toDepot = true
  train.returnDepot = train.stopIdx === 0 ? 0 : 1
  train.returnCleared = true
  train.returnReason = train.fault ? 'fault' : 'service'
  train.depotMovement = 'inbound'
  train.state = 'dwell'
  train.dwellT = 15
  train.dwellTotal = 15
  train.hold = 'none'
  train.emergencyStop = false
  train.speed = 0
  train.servicePlan = null
  train.statusNote = '终点收车，清客后驶入车库'
  cancelSignalRequests(s, train.id)
}

function spawnDir(s: GameState, depotId: DepotId, num: number, scheduledTurnbackAt: number | null, plannedCycle = false) {
  const geo = s.geo!
  const d: Dir = depotId === 0 ? 0 : 1
  const startIdx = s.depots[depotId].stationIdx
  const t: TrainState = {
    id: `t${s.seq}`,
    num,
    dir: d,
    originDepot: depotId,
    pos:
      depotId === 0
        ? -DEPOT_APPROACH
        : s.line!.loop
          ? geo.km[startIdx] + DEPOT_APPROACH
          : geo.total + DEPOT_APPROACH,
    speed: 0,
    state: 'run',
    dwellT: 0,
    dwellTotal: 0,
    pax: 0,
    cap: s.line!.cap,
    skip: false,
    expressStops: null,
    fault: null,
    stopIdx: startIdx,
    nextStopIdx: startIdx,
    depotMovement: 'outbound',
    toDepot: false,
    returnDepot: null,
    returnCleared: false,
    returnReason: null,
    statusNote: scheduledTurnbackAt === null
      ? '列车正从车库驶出'
      : `小交路，终到${s.line!.stations[scheduledTurnbackAt].name}`,
    hold: 'none',
    heldUntil: 0,
    emergencyStop: false,
    departAt: s.clock,
    lastArrival: 0,
    delayMin: 0,
    manualVmax: null,
    overrideEnabled: false,
    overrideSpeed: s.line!.cruise,
    overrideSignals: false,
    boardingCredit: 0,
    lastBoard: 0,
    lastAlight: 0,
    medicalStop: false,
    turnbackAt: scheduledTurnbackAt,
    turnbackPhase: null,
    turnbackReadyAt: 0,
    destinationIdx: scheduledTurnbackAt ?? (d === 0 ? s.line!.stations.length - 1 : 0),
    scheduledShortTurn: scheduledTurnbackAt !== null,
    plannedCycle,
    servicePlan: null,
  }
  planDepotTrain(s, t)
  s.seq++
  s.trains.push(t)
}

function recordEvent(s: GameState, ev: GameEvent, outcome: string) {
  s.eventLog.push({
    id: ev.id,
    defId: ev.defId,
    title: ev.title,
    desc: ev.desc,
    level: ev.level,
    label: targetLabel(s, ev.target),
    time: s.clock,
    outcome,
  })
  if (s.eventLog.length > 120) s.eventLog.splice(0, s.eventLog.length - 120)
}

function spawnEvent(s: GameState) {
  const cands: { def: EventDef; target: EventTarget }[] = []
  for (const def of EVENT_DEFS) {
    const w = def.weight(s)
    if (w <= 0) continue
    const target = def.pickTarget(s)
    if (!target) continue
    cands.push({ def, target })
  }
  if (!cands.length) return
  let total = 0
  for (const c of cands) total += c.def.weight(s)
  let r = Math.random() * total
  let chosen = cands[0]
  for (const c of cands) {
    r -= c.def.weight(s)
    if (r <= 0) {
      chosen = c
      break
    }
  }
  startEvent(s, chosen.def.id, chosen.target)
}

export function startEvent(s: GameState, defId: string, target: EventTarget): GameEvent | undefined {
  const def = EVENT_DEFS.find((value) => value.id === defId)
  if (!def) return
  const level = def.level ?? 'major'
  const ev: GameEvent = {
    id: `ev${s.eventSeq++}`,
    defId: def.id,
    title: def.title,
    desc: def.makeDesc(target, s),
    target: target,
    timeoutAt: s.time + def.timeoutMin * 60 / TIME_SCALE,
    answered: level === 'minor',
    level,
  }
  if (def.id === 'signalFault') {
    ev.signalFailure = { repairAt: null, manualReleases: 0, overdue: false, repairNotified: false, durationSeconds: Math.round((3 + Math.random() * 3) * 60) }
    // 限时及抢修时长均按界面游戏时钟计。
    ev.timeoutAt = s.time + def.timeoutMin * 60 / TIME_SCALE
  }

  // 普通事件不进处置列表：立即自动生效并记入事件记录，仅作通报。
  if (level === 'minor') {
    def.autoApply?.(s, ev)
    recordEvent(s, ev, '自动生效')
    addLog(s, `通报：${targetLabel(s, target)}${def.title}，自动生效`, 'info')
    return ev
  }

  s.events.push(ev)
  initializeIncident(s, ev)
  if (ev.signalFailure) {
    setSignalControlMode(s, 'departure', ev.target.stationIdx!, ev.target.dir!, 'closed')
  }
  recordEvent(s, ev, '待处置')
  addLog(
    s,
    `突发事件：${targetLabel(s, target)}${def.title}`,
    def.severity === 'critical' ? 'danger' : def.severity === 'danger' ? 'warn' : 'info',
  )
  return ev
}

function stepEvents(s: GameState) {
  if (s.clock <= s.endAt && s.clock >= (s.crowdNoticeAt ?? 0)) {
    const stationIdx = s.stations.findIndex((station, i) => station.wait[0] + station.wait[1] > crowdThreshold(s, i) * 1.3)
    if (stationIdx >= 0) {
      const count = Math.round(s.stations[stationIdx].wait[0] + s.stations[stationIdx].wait[1])
      const ev: GameEvent = {
        id: `ev${s.eventSeq++}`, defId: 'crowdNotice', title: '大客流通知',
        desc: `站台候车约${count}人，站务正在疏导，无需确认。`, target: { stationIdx },
        timeoutAt: s.time, answered: true, level: 'minor',
      }
      recordEvent(s, ev, '客流通报')
      addLog(s, `${targetLabel(s, ev.target)}候车约${count}人，站务正在疏导`, 'info')
      s.crowdNoticeAt = s.clock + 60 * 60
    }
  }
  for (let i = s.events.length - 1; i >= 0; i--) {
    const ev = s.events[i]
    if (ev.answered) {
      s.events.splice(i, 1)
      continue
    }
    if (ev.work) {
      stepIncident(s, ev)
      continue
    }
    if (ev.signalFailure) {
      const failure = ev.signalFailure
      if (!failure.overdue && failure.repairAt === null && s.time > ev.timeoutAt) {
        failure.overdue = true
        s.stats.missed++
        s.stats.safety = Math.max(0, s.stats.safety - 10)
        const record = s.eventLog.find((value) => value.id === ev.id)
        if (record) record.outcome = '联系抢修超时，信号仍待人工处置'
        addLog(s, `${targetLabel(s, ev.target)}信号故障联系抢修超时，列车继续受阻`, 'danger')
      }
      if (signalRepairComplete(s, ev) && !failure.repairNotified) {
        failure.repairNotified = true
        const record = s.eventLog.find((value) => value.id === ev.id)
        if (record) record.outcome = '抢修完成，等待调度恢复自动'
        addLog(s, `${targetLabel(s, ev.target)}信号抢修完成，请将故障信号恢复自动`, 'ok')
      }
      if (signalRepairComplete(s, ev) && s.signals.departures.some((signal) => signal.stationIdx === ev.target.stationIdx && signal.dir === ev.target.dir && signal.controlMode === 'auto')) {
        applyAction(s, { type: 'setSignalMode', signalType: 'departure', stationIdx: ev.target.stationIdx!, dir: ev.target.dir!, mode: 'auto' })
      }
      continue
    }
    if (s.time > ev.timeoutAt) {
      const def = EVENT_DEFS.find((d) => d.id === ev.defId)!
      s.stats.missed++
      s.stats.safety = Math.max(0, s.stats.safety - def.timeoutPenalty)
      s.stats.satisfaction = Math.max(0, s.stats.satisfaction - 6)
      const record = s.eventLog.find((rec) => rec.id === ev.id)
      if (record) record.outcome = '未及时处置'
      addLog(s, `未及时处置：${targetLabel(s, ev.target)}${ev.title}，安全分下降`, 'danger')
      if (def.id === 'breakdown' && ev.target.trainId) {
        const t = s.trains.find((x) => x.id === ev.target.trainId)
        if (t) {
          t.hold = 'none'
          t.state = 'run'
          t.heldUntil = 0
          t.fault = {
            kind: 'breakdown',
            label: '故障待处理·限速运行',
            vmax: 5,
            dwellMult: 1,
            until: s.time + 15 * 60,
          }
          t.statusNote = '故障未及时处置，限速运行'
        }
      }
      if (s.modal?.kind === 'event' && s.modal.eventId === ev.id) s.modal = null
      s.events.splice(i, 1)
    }
  }
  if (s.clock <= s.endAt && s.time >= s.eventCooldownUntil && s.events.length < MAX_EVENTS) {
    // 低频抽样，平稳班次可能没有重要故障。
    if (Math.random() < 0.5) spawnEvent(s)
    s.eventCooldownUntil = s.time + EVENT_COOLDOWN_S + rnd(0, 2 * 3600 / TIME_SCALE)
  }
}

function stepScore(s: GameState, dt: number) {
  const st = s.stats
  const avgWait =
    st.boardTotal > 0 ? st.waitTotal / st.boardTotal : 0
  const target = 100 - Math.max(0, avgWait - 3.5) * 9
  const satisfactionRecovery = (target - st.satisfaction) * Math.min(1, dt / 240)
  for (let i = 0; i < s.stations.length; i++) {
    const w = s.stations[i].wait[0] + s.stations[i].wait[1]
    if (w > crowdThreshold(s, i) * 1.15) {
      st.satisfaction -= (0.35 * dt) / 60
    }
  }
  for (const train of s.trains) {
    if (train.emergencyStop && train.state !== 'out' && train.pax > 0) {
      st.satisfaction -= (0.8 * dt) / 60
    }
  }
  let severeServiceGap = false
  if (s.clock <= s.endAt) {
    for (let i = 0; i < s.stations.length && !severeServiceGap; i++) {
      for (const dir of [0, 1] as Dir[]) {
        if (!s.line!.loop && ((i === 0 && dir === 1) || (i === s.stations.length - 1 && dir === 0))) continue
        const previousArrival = s.stations[i].lastArrival[dir]
        if (s.clock < (s.demandOpenAt[i]?.[dir] ?? 0)) continue
        const firstExpected = s.firstServiceExpectedAt?.[i]?.[dir] ?? (s.demandOpenAt[i]?.[dir] ?? s.clock) + 20 * 60
        const elapsed = previousArrival < 0 ? s.clock - firstExpected : (s.time - previousArrival) * TIME_SCALE
        // 两倍间隔至少两分钟，尚未接近阈值时无需推算该站交路间隔。
        if (elapsed <= 120) continue
        if (elapsed > 2 * sectionHeadwayMin(s, i, dir) * 60) {
          severeServiceGap = true
          break
        }
      }
    }
  }
  if (severeServiceGap) {
    if (!s.severeServiceGap) st.satisfaction -= SERVICE_GAP_INITIAL_PENALTY
    st.satisfaction -= SERVICE_GAP_PENALTY_PER_MINUTE * dt * TIME_SCALE / 60
    st.satisfaction += Math.min(0, satisfactionRecovery)
  } else st.satisfaction += satisfactionRecovery
  s.severeServiceGap = severeServiceGap
  st.satisfaction = clamp(st.satisfaction, 0, 100)
  st.safety = clamp(st.safety, 0, 100)
}

function finish(s: GameState) {
  const st = s.stats
  const punctPct = st.arrivals ? (100 * st.punctual) / st.arrivals : 100
  const effPct = st.effCount ? (100 * st.effSum) / st.effCount : 100
  const score = 0.3 * punctPct + 0.35 * st.satisfaction + 0.25 * st.safety + 0.1 * effPct
  s.score = Math.round(score)
  s.grade =
    s.score >= 90 ? 'S' : s.score >= 80 ? 'A' : s.score >= 70 ? 'B' : s.score >= 60 ? 'C' : 'D'
  s.phase = 'summary'
  addLog(s, `收班：本班次综合评分 ${s.score} 分，等级 ${s.grade}`, 'ok')
}

export function stepSimulation(s: GameState, dt: number) {
  if (s.phase !== 'playing') return
  if (s.paused) return
  if (s.modal) return
  let remaining = dt
  const startTime = s.time
  const startClock = s.clock
  while (remaining > 1e-6) {
    const step = Math.min(remaining, MAX_SUBSTEP)
    remaining -= step
    // time 为真实仿真时钟，驱动列车/事件；clock 为游戏时钟，仅用于班次进度与客流时段。
    s.time = startTime + (dt - remaining)
    s.clock = startClock + (dt - remaining) * TIME_SCALE
    stepEndOfService(s)
    stepSlowZones(s)
    stepDepots(s)
    stepDemand(s, step)
    syncSignalSystem(s)
    stepTurnbacks(s, (text, kind) => addLog(s, text, kind), (train) => recordStationArrival(s, train, train.stopIdx))
    syncSignalSystem(s)
    const operations = trainOperations(s)
    for (const t of [...s.trains]) stepTrain(s, t, step, operations)
    stepAutoDispatch(s)
    stepEvents(s)
    syncSignalSystem(s)
    stepScore(s, step)
    if (
      s.clock > s.endAt &&
      s.lastDepartureSent[0] &&
      s.lastDepartureSent[1] &&
      s.trains.length === 0
    ) {
      finish(s)
      return
    }
    if (s.phase !== 'playing') return
  }
}

// 现实时间 → 游戏时钟换算，用于展示按班次时钟规划的时刻。
export function toClock(s: GameState, realTime: number): number {
  return s.clock + (realTime - s.time) * TIME_SCALE
}

function takeOverControls(s: GameState, matches: (control: IncidentControl) => boolean) {
  for (const event of s.events) {
    for (const control of event.work?.controls ?? []) {
      if (matches(control)) control.cancelled = true
    }
  }
}

export function applyAction(s: GameState, a: Action): GameState {
  switch (a.type) {
    case 'start':
      return initGame(a.cfg)
    case 'restart': {
      s.phase = 'home'
      s.cfg = null
      s.line = null
      s.geo = null
      s.modal = null
      s.trains = []
      s.signals = { blocks: [[], []], departures: [], entries: [], blockSignals: [] }
      s.turnbacks = []
      return s
    }
    case 'tick':
      stepSimulation(s, a.dt)
      return s
    case 'openTrain': {
      const t = s.trains.find((x) => x.id === a.trainId)
      if (t) s.modal = { kind: 'train', trainId: a.trainId }
      return s
    }
    case 'openEvent': {
      const ev = s.events.find((x) => x.id === a.eventId)
      if (ev) s.modal = { kind: 'event', eventId: a.eventId }
      return s
    }
    case 'focusIncidentControl': {
      const control = s.events.find((event) => event.id === a.eventId)?.work?.controls[a.controlIdx]
      if (!control) return s
      const focus = control.kind === 'signal'
        ? { kind: 'signal' as const, id: `${control.signalType}:${control.stationIdx}:${control.dir}` }
        : control.kind === 'hold'
          ? { kind: 'train' as const, id: control.trainId }
          : { kind: 'station' as const, id: String(control.kind === 'skip' ? control.stationIdx : control.sectionIdx) }
      s.controlFocus = { ...focus, sequence: (s.controlFocus?.sequence ?? 0) + 1 }
      s.modal = null
      return s
    }
    case 'focusControl':
      s.controlFocus = { kind: a.kind, id: a.id, sequence: (s.controlFocus?.sequence ?? 0) + 1 }
      s.modal = null
      return s
    case 'startIncidentWork': {
      const ev = s.events.find((event) => event.id === a.eventId && !event.answered)
      if (ev) startIncidentWork(s, ev)
      return s
    }
    case 'cancelIncidentControl': {
      const ev = s.events.find((event) => event.id === a.eventId && !event.answered)
      if (ev) {
        cancelIncidentControl(s, ev, a.controlIdx, (train) => dispatchReleaseAtStation(s, train, trainOperations(s)))
        stepIncident(s, ev)
      }
      return s
    }
    case 'restoreIncident': {
      const ev = s.events.find((event) => event.id === a.eventId && !event.answered)
      if (ev?.work?.stage !== 'ready') return s
      ev.work.controls.forEach((_control, index) =>
        cancelIncidentControl(s, ev, index, (train) => dispatchReleaseAtStation(s, train, trainOperations(s))))
      stepIncident(s, ev)
      return s
    }
    case 'requestSignalRepair': {
      const ev = s.events.find((event) => event.id === a.eventId && !event.answered)
      if (!ev?.signalFailure || ev.signalFailure.repairAt !== null) return s
      ev.signalFailure.repairAt = s.time + (ev.signalFailure.durationSeconds ?? 3 * 60) / TIME_SCALE
      const record = s.eventLog.find((value) => value.id === ev.id)
      if (record) record.outcome = '已联系抢修，人工逐列放行中'
      addLog(s, `${targetLabel(s, ev.target)}信号工已出发，预计${Math.ceil((ev.signalFailure.durationSeconds ?? 180) / 60)}运营分钟修复；期间请逐列开放出站信号`, 'info')
      return s
    }
    case 'focusEventSignal': {
      const ev = s.events.find((event) => event.id === a.eventId && !event.answered)
      if (!ev?.signalFailure) return s
      s.signalFocus = {
        stationIdx: ev.target.stationIdx!,
        dir: ev.target.dir!,
        sequence: (s.signalFocus?.sequence ?? 0) + 1,
      }
      s.modal = null
      return s
    }
    case 'closeModal':
      s.modal = null
      return s
    case 'hold': {
      const t = s.trains.find((x) => x.id === a.trainId)
      if (!t || t.state === 'out' || t.state === 'turnback') return s
      takeOverControls(s, (control) => control.kind === 'hold' && control.trainId === t.id)
      if (t.state === 'run') {
        // 运行中列车：接收指令，下一站自行减速扣停。
        t.hold = 'next'
        t.heldUntil = Infinity
        t.statusNote = '调度扣停（下一站）'
        addLog(s, `${t.num}号列车已收到扣车指令，下一站扣停`, 'info')
      } else {
        // 停站列车：已停止，就地扣停。
        t.hold = 'now'
        t.heldUntil = Infinity
        t.statusNote = '调度扣停'
        addLog(s, `${t.num}号列车已扣停`, 'info')
      }
      return s
    }
    case 'release': {
      const t = s.trains.find((x) => x.id === a.trainId)
      if (!t) return s
      takeOverControls(s, (control) => control.kind === 'hold' && control.trainId === t.id)
      if (t.emergencyStop) {
        t.hold = 'none'
        t.heldUntil = 0
        addLog(s, `${t.num}号列车已解除扣车（仍处于紧急停车状态）`, 'info')
        return s
      }
      if (t.state === 'held') {
        const waitingForSignal = dispatchReleaseAtStation(s, t, trainOperations(s))
        addLog(
          s,
          `${t.num}号列车调度放行${waitingForSignal ? '，等待发车信号' : ''}`,
          waitingForSignal ? 'info' : 'ok',
        )
      } else {
        t.hold = 'none'
        t.statusNote = t.fault ? '故障限速运行' : '正常运行'
      }
      return s
    }
    case 'emergencyStop': {
      const t = s.trains.find((x) => x.id === a.trainId)
      if (t) activateEmergencyStop(s, t)
      return s
    }
    case 'releaseEmergencyStop': {
      const t = s.trains.find((x) => x.id === a.trainId)
      if (!t || !t.emergencyStop || t.speed > 1e-6) return s
      t.emergencyStop = false
      if (t.hold === 'now') {
        t.state = 'held'
        t.statusNote = '调度扣停'
        addLog(s, `${t.num}号列车已解除紧急停车（仍受扣车限制）`, 'info')
        return s
      }
      const savedHold = t.hold
      const waitingForSignal = t.state === 'held'
        ? dispatchReleaseAtStation(s, t, trainOperations(s))
        : false
      t.hold = savedHold
      if (savedHold === 'next' && t.state === 'run') t.statusNote = '紧急停车已解除，下一站扣停'
      else if (!waitingForSignal && t.state === 'run') {
        t.statusNote = t.toDepot ? '空车回库' : t.fault ? '故障限速运行' : '正常运行'
      }
      addLog(s, `${t.num}号列车已解除紧急停车${waitingForSignal ? '，等待发车信号' : ''}`, waitingForSignal ? 'info' : 'ok')
      return s
    }
    case 'departNow': {
      const t = s.trains.find((x) => x.id === a.trainId)
      if (!t || t.state !== 'dwell' || t.toDepot || t.hold !== 'none' || t.emergencyStop || t.turnbackPhase) return s
      const waiting = departNow(s, t, trainOperations(s))
      addLog(
        s,
        waiting ? `${t.num}号列车已关门，等待发车信号` : `${t.num}号列车立即关门发车`,
        waiting ? 'info' : 'ok',
      )
      return s
    }
    case 'skip': {
      const t = s.trains.find((x) => x.id === a.trainId)
      if (t && t.state !== 'turnback') {
        t.skip = true
        addLog(s, `${t.num}号列车已设定下一站跳停`, 'info')
      }
      return s
    }
    case 'cancelSkip': {
      const t = s.trains.find((x) => x.id === a.trainId)
      if (t) t.skip = false
      return s
    }
    case 'setExpressStops': {
      const t = s.trains.find((x) => x.id === a.trainId)
      if (!t || t.state === 'turnback') return s
      t.expressStops = a.stationIdxs?.length
        ? [...new Set(a.stationIdxs)].sort((left, right) => left - right)
        : null
      t.statusNote = t.expressStops
        ? `大站车，指定停靠 ${t.expressStops.length} 站`
        : t.fault
          ? '故障限速运行'
          : '正常运行'
      addLog(
        s,
        `${t.num}号列车${t.expressStops ? `启用大站车，停靠 ${t.expressStops.length} 站` : '取消大站车'}`,
        'info',
      )
      return s
    }
    case 'setTurnbackPlan': {
      const t = s.trains.find((train) => train.id === a.trainId)
      const station = s.line!.stations[a.stationIdx]
      const facility = turnbackFacility(s, a.stationIdx)
      if (!t || !station || !facility || t.toDepot || t.state === 'turnback') return s
      const ahead = s.line!.loop
        ? a.stationIdx !== t.stopIdx
        : t.dir === 0 ? a.stationIdx > t.stopIdx : a.stationIdx < t.stopIdx
      const alreadyAssigned = s.trains.some((train) =>
        train.id !== t.id && train.turnbackAt === a.stationIdx,
      )
      if (!ahead || alreadyAssigned) {
        if (alreadyAssigned) addLog(s, `${station.name}存放线已有折返任务，请完成后再安排下一列`, 'warn')
        return s
      }
      t.turnbackAt = a.stationIdx
      t.destinationIdx = a.stationIdx
      t.scheduledShortTurn = false
      t.shortTurnCycleTarget = null
      facility.controlMode = 'manual'
      if (t.servicePlan) {
        const started = t.servicePlan.started
        const trip = t.servicePlan.trip
        assignServicePlan(s, t, t.servicePlan.originIdx, t.servicePlan.departureAt, 'short')
        t.servicePlan!.started = started
        t.servicePlan!.trip = trip
      }
      t.statusNote = `计划在${station.name}中间折返`
      addLog(s, `${t.num}号列车设置小交路，计划在${station.name}折返`, 'info')
      return s
    }
    case 'cancelTurnbackPlan': {
      const t = s.trains.find((train) => train.id === a.trainId)
      if (!t) return s
      const stationName = t.turnbackAt === null ? '' : s.line!.stations[t.turnbackAt].name
      if (cancelTurnbackPlan(s, t)) {
        if (t.servicePlan) {
          const started = t.servicePlan.started
          const trip = t.servicePlan.trip
          assignServicePlan(s, t, t.servicePlan.originIdx, t.servicePlan.departureAt, s.line!.loop ? 'loop' : 'full')
          t.servicePlan!.started = started
          t.servicePlan!.trip = trip
        }
        addLog(s, `${t.num}号列车已取消${stationName ? `${stationName}站` : ''}中间折返`, 'info')
      }
      else addLog(s, `${t.num}号列车折返进路已办理，不能取消`, 'warn')
      return s
    }
    case 'operateTurnbackRoute': {
      syncSignalSystem(s)
      const message = operateTurnbackRoute(s, a.stationIdx)
      addLog(s, message ?? `${s.line!.stations[a.stationIdx]?.name ?? '该站'}折返进路暂不能办理：道岔区或存放线闭塞占用`, message ? 'ok' : 'warn')
      syncSignalSystem(s)
      return s
    }
    case 'setTurnbackMode': {
      const facility = turnbackFacility(s, a.stationIdx)
      if (facility) {
        facility.controlMode = a.mode
        addLog(s, `${s.line!.stations[a.stationIdx].name}折返进路切换为${a.mode === 'auto' ? '按运行图自动办理' : '人工办理'}`, 'info')
      }
      return s
    }
    case 'limitSpeed': {
      const t = s.trains.find((x) => x.id === a.trainId)
      if (t && t.state !== 'out' && t.state !== 'turnback') {
        t.manualVmax = a.vmax
        t.statusNote = `人工限速 ${Math.round(a.vmax * 3.6)}km/h`
        addLog(s, `${t.num}号列车已施加限速 ${Math.round(a.vmax * 3.6)}km/h`, 'warn')
      }
      return s
    }
    case 'unlimitSpeed': {
      const t = s.trains.find((x) => x.id === a.trainId)
      if (t) {
        t.manualVmax = null
        if (!t.fault && !t.toDepot) t.statusNote = '正常运行'
        addLog(s, `${t.num}号列车已解除限速`, 'ok')
      }
      return s
    }
    case 'setOverride': {
      const t = s.trains.find((x) => x.id === a.trainId)
      if (!t || t.state === 'out' || t.state === 'turnback') return s
      if (a.enabled !== undefined) t.overrideEnabled = a.enabled
      if (a.speed !== undefined) t.overrideSpeed = a.speed
      if (a.passSignals !== undefined) t.overrideSignals = a.passSignals
      t.statusNote = t.overrideEnabled
        ? `超驰控制 ${Math.round(t.overrideSpeed * 3.6)}km/h${t.overrideSignals ? '，允许越过红灯' : ''}`
        : t.fault
          ? '故障限速运行'
          : '正常运行'
      addLog(
        s,
        `${t.num}号列车${t.overrideEnabled ? `启用超驰控制，目标速度${Math.round(t.overrideSpeed * 3.6)}km/h${t.overrideSignals ? '，允许越过红灯' : ''}` : '退出超驰控制'}`,
        t.overrideEnabled ? 'danger' : 'ok',
      )
      return s
    }
    case 'addTrain': {
      if (s.clock > s.endAt) {
        addLog(s, '末班发车时间已过，车库停止加开', 'warn')
        return s
      }
      if (!depotDepartureClear(s, 0)) {
        s.dispatchQueue[0]++
        s.nextDep[0] = s.time
        s.depots[0].nextDispatchAt = s.time
        addLog(s, '沈杜公路车库发车暂缓：前方区间有车', 'warn')
      } else if (launchFromDepot(s, 0, true)) {
        addLog(s, `沈杜公路车库加开列车（待命 ${s.fleet.spare} 列）`, 'ok')
      } else {
        addLog(s, '沈杜公路车库暂无可加开车辆', 'warn')
      }
      return s
    }
    case 'dispatchDepot': {
      if (s.clock > s.endAt) {
        addLog(s, '末班发车时间已过，车库停止发车', 'warn')
        return s
      }
      const name = s.line!.stations[s.depots[a.depotId].stationIdx].name
      if (!depotDepartureClear(s, a.depotId)) {
        s.dispatchQueue[a.depotId]++
        s.nextDep[a.depotId] = s.time
        s.depots[a.depotId].nextDispatchAt = s.time
        addLog(s, `${name}车库发车暂缓，待出库进路开放后自动发出`, 'warn')
        return s
      }
      if (launchFromDepot(s, a.depotId, true)) addLog(s, `${name}车库手动发车（待命 ${s.fleet.spare} 列）`, 'ok')
      else addLog(s, `${name}车库暂无可加开车辆`, 'warn')
      return s
    }
    case 'setSignalMode': {
      takeOverControls(s, (control) => control.kind === 'signal' && control.signalType === a.signalType && control.stationIdx === a.stationIdx && control.dir === a.dir)
      const ev = a.signalType === 'departure' ? signalFailureAt(s, a.stationIdx, a.dir) : undefined
      if (ev && a.mode === 'auto' && signalRepairComplete(s, ev)) {
        ev.answered = true
        if (!ev.signalFailure!.overdue) s.stats.resolved++
        const record = s.eventLog.find((value) => value.id === ev.id)
        if (record) record.outcome = `已恢复自动，人工放行 ${ev.signalFailure!.manualReleases} 列${ev.signalFailure!.overdue ? '（曾超时）' : ''}`
        addLog(s, `${targetLabel(s, ev.target)}信号恢复自动，事件处置完成`, 'ok')
      }
      setSignalControlMode(s, a.signalType, a.stationIdx, a.dir, a.mode)
      addLog(
        s,
        `${s.line!.stations[a.stationIdx].name}${a.dir === 0 ? '下行' : '上行'}${a.signalType === 'entry' ? '入站' : '出站'}信号切换为${a.mode === 'auto' ? '自动' : a.mode === 'once' ? '人工开放一次' : a.mode === 'open' ? '人工常开' : '人工常闭'}`,
        a.mode === 'auto' ? 'ok' : 'warn',
      )
      return s
    }
    case 'setBlockSignalMode': {
      setBlockSignalControlMode(s, a.sectionIdx, a.boundaryIdx, a.dir, a.mode)
      const sectionEnd = (a.sectionIdx + 1) % s.line!.stations.length
      const signalNumber = a.dir === 0
        ? a.boundaryIdx + 1
        : s.geo!.sectionBlocks[a.sectionIdx] - a.boundaryIdx - 1
      addLog(
        s,
        `${s.line!.stations[a.sectionIdx].name}—${s.line!.stations[sectionEnd].name}${a.dir === 0 ? '下行' : '上行'}第${signalNumber}区间信号切换为${a.mode === 'auto' ? '自动' : a.mode === 'once' ? '人工开放一次' : a.mode === 'open' ? '人工常开' : '人工常闭'}`,
        a.mode === 'auto' ? 'ok' : 'warn',
      )
      return s
    }
    case 'removeTrain': {
      const t = s.trains.find((x) => x.id === a.trainId)
      if (!t || t.toDepot || t.emergencyStop) return s
      if (t.state === 'turnback') {
        if (t.turnbackPhase === 'terminal') {
          retireAtTerminal(s, t)
          addLog(s, `${t.num}号列车终点收车回库`, 'info')
        }
        return s
      }
      takeOverControls(s, (control) => control.kind === 'hold' && control.trainId === t.id)
      beginReturnToDepot(s, t, t.fault ? 'fault' : 'manual')
      if (s.modal?.kind === 'train' && s.modal.trainId === a.trainId) s.modal = null
      addLog(s, `${t.num}号列车已安排下一站清客，按线路回库`, 'info')
      return s
    }
    case 'setSpeed':
      s.speed = a.speed
      return s
    case 'setDirCruise': {
      const kmh = a.vmax === null ? Math.round(s.line!.cruise * 3.6) : Math.round(a.vmax * 3.6)
      const useDefault = a.vmax === null || kmh === Math.round(s.line!.cruise * 3.6)
      s.dirCruise[a.dir] = useDefault ? null : a.vmax
      const dirName = s.line!.loop ? (a.dir === 0 ? '内圈' : '外圈') : (a.dir === 0 ? '下行' : '上行')
      addLog(s, `${dirName}运行速度${useDefault ? '恢复默认' : '设为'} ${kmh} km/h`, 'info')
      return s
    }
    case 'setHeadwayStrategy': {
      const previous = plannedFleetRequirements(s)
      s.headwayStrategy = a.strategy
      s.depots.forEach((depot) => { depot.dispatchStrategy = a.strategy })
      updateFleetPlanForStrategy(s, previous)
      if (s.clock < s.endAt) {
        for (const depot of s.depots) {
          depot.lastDispatchAt ??= s.time
          scheduleNextDepotDispatch(s, depot.id, depot.lastDispatchAt)
        }
      }
      addLog(
        s,
        `线路策略切换为${a.strategy === 'default' ? '默认' : a.strategy === 'offpeak' ? '平峰' : a.strategy === 'peak' ? '高峰' : '不间断'}，两端目标间隔${depotServiceHeadwayMin(s, 0).toFixed(1)} / ${depotServiceHeadwayMin(s, 1).toFixed(1)}分钟`,
        'info',
      )
      return s
    }
    case 'setDepotHeadwayStrategy': {
      const depot = s.depots[a.depotId]
      const previous = plannedFleetRequirements(s)
      depot.dispatchStrategy = a.strategy
      updateFleetPlanForStrategy(s, previous)
      if (s.clock < s.endAt) {
        for (const item of s.depots) {
          if (item.id === a.depotId || item.lastDispatchAt !== undefined) {
            item.lastDispatchAt ??= s.time
            scheduleNextDepotDispatch(s, item.id, item.lastDispatchAt)
          }
        }
      }
      addLog(
        s,
        `${s.line!.stations[depot.stationIdx].name}车库切换为${a.strategy === 'default' ? '默认' : a.strategy === 'offpeak' ? '平峰' : a.strategy === 'peak' ? '高峰' : '不间断'}发车，目标间隔${depotServiceHeadwayMin(s, a.depotId).toFixed(1)}分钟`,
        'info',
      )
      return s
    }
    case 'openStrategy':
      s.modal = { kind: 'strategy' }
      return s
    case 'togglePause':
      s.paused = !s.paused
      return s
    case 'answerEvent': {
      const ev = s.events.find((x) => x.id === a.eventId)
      if (!ev || ev.answered) return s
      const def = EVENT_DEFS.find((d) => d.id === ev.defId)!
      const opt = def.options[a.optionIdx]
      if (!opt) return s
      ev.answered = true
      opt.apply(s, ev)
      const tgt = targetLabel(s, ev.target)
      const record = s.eventLog.find((rec) => rec.id === ev.id)
      if (opt.riskP && Math.random() < opt.riskP) {
        if (opt.riskApply) opt.riskApply(s, ev)
        if (record) record.outcome = `${opt.label}（风险发生）`
        addLog(s, `${tgt}${def.title}：${opt.label}——风险发生！`, 'danger')
      } else {
        s.stats.resolved++
        if (record) record.outcome = opt.label
        addLog(s, `${tgt}${def.title}已处置：${opt.label}`, 'ok')
      }
      if (s.modal?.kind === 'event' && s.modal.eventId === a.eventId) s.modal = null
      return s
    }
    case 'openEventLog':
      s.modal = { kind: 'eventLog' }
      return s
  }
}

export function fmtClock(t: number): string {
  const h = Math.floor(t / 3600)
  const m = Math.floor((t % 3600) / 60)
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
}

export function fmtCountdown(seconds: number): string {
  const total = Math.max(0, Math.ceil(seconds))
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}
