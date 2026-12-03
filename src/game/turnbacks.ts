import { BASE_DWELL, TIME_SCALE, TRAIN_LEN, TURNBACK_CHANGE_SECONDS, TURNBACK_CLEAR_SECONDS, TURNBACK_ROUTE_SECONDS } from './constants'
import { stationStopPosition } from './geometry'
import { turnbackStationIndexes } from './infrastructure'
import { planTurnbackDeparture } from './servicePlan'
import type {
  Dir,
  GameState,
  TrainState,
  TurnbackFacilityState,
} from './types'

const ROUTE_SECONDS = TURNBACK_ROUTE_SECONDS
const CHANGE_END_SECONDS = TURNBACK_CHANGE_SECONDS
const CLEAR_PASSENGERS_SECONDS = TURNBACK_CLEAR_SECONDS

// 进入折返线、换端后，超驰、大站车、跳停和临时限速都不再沿用。扣车和交路计划保留。
export function clearTrainSpecialControls(train: TrainState) {
  train.overrideEnabled = false
  train.overrideSignals = false
  train.expressStops = null
  train.skip = false
  train.manualVmax = null
}
// 仅检查道岔咽喉的实际近端范围；停在两侧站台信号前的列车由联锁信号继续防护，
// 不应因为与道岔同属一个长闭塞而让折返进路永久无法建立。
const SWITCH_CLEARANCE = 30

function terminalDestination(s: GameState, dir: Dir) {
  return dir === 0 ? s.line!.stations.length - 1 : 0
}

export function createTurnbackFacilities(s: Pick<GameState, 'line'>): TurnbackFacilityState[] {
  const last = s.line!.stations.length - 1
  const indexes = turnbackStationIndexes(s.line!)
    .filter((stationIdx) => s.line!.loop || (stationIdx > 0 && stationIdx < last))
  return indexes.map((stationIdx) => ({
    stationIdx,
    controlMode: 'auto',
    sidingBlock: { occupiedBy: null, reservedBy: null },
    route: null,
  }))
}

export function turnbackFacility(s: GameState, stationIdx: number) {
  return s.turnbacks.find((facility) => facility.stationIdx === stationIdx)
}

export function turnbackTrain(s: GameState, facility: TurnbackFacilityState) {
  const trainId = facility.route?.trainId ?? facility.sidingBlock.occupiedBy ?? facility.sidingBlock.reservedBy
  if (trainId) return s.trains.find((train) => train.id === trainId) ?? null
  return s.trains.filter((train) => train.stopIdx === facility.stationIdx && train.turnbackPhase === 'platform')
    .sort((a, b) => a.lastArrival - b.lastArrival)[0] ?? null
}

export function turnbackTrainVisibleOnTrack(train: TrainState) {
  if (train.state !== 'turnback') return train.state !== 'out'
  return train.turnbackPhase === 'platform' || train.turnbackPhase === 'terminal'
}

export function turnbackDoorsOpen(s: GameState, train: TrainState): boolean {
  if (train.turnbackPhase === 'terminal') return s.time < train.turnbackReadyAt - CHANGE_END_SECONDS / TIME_SCALE
  return train.turnbackPhase === 'platform' && s.time < train.turnbackReadyAt
}

function switchAreaClear(s: GameState, stationIdx: number, trainId: string) {
  const switchPosition = s.geo!.km[stationIdx]
  return s.trains.every((train) => {
    if (train.id === trainId || train.state === 'out' || train.depotMovement !== null) return true
    if (train.state === 'turnback' && ['stored', 'awaiting_out', 'exiting'].includes(train.turnbackPhase ?? '')) {
      return true
    }
    let distance = Math.abs(train.pos - switchPosition)
    if (s.line!.loop) distance = Math.min(distance, s.geo!.total - distance)
    return distance > SWITCH_CLEARANCE
  })
}

function receivingPlatformClear(s: GameState, stationIdx: number, dir: Dir, trainId: string) {
  const stopPosition = stationStopPosition(s, stationIdx, dir)
  return s.trains.every((other) => {
    if (
      other.id === trainId || other.state === 'out' ||
      (other.state === 'turnback' && ['stored', 'awaiting_out'].includes(other.turnbackPhase ?? '')) ||
      other.dir !== dir
    ) return true
    // 出库列车已经取得始发站台的进路，应先完成进站。
    if (other.depotMovement === 'outbound' && other.nextStopIdx === stationIdx) return false
    let distance = Math.abs(other.pos - stopPosition)
    if (s.line!.loop) distance = Math.min(distance, s.geo!.total - distance)
    return distance >= TRAIN_LEN + 20
  })
}

function automaticRouteControlBlocked(s: GameState, facility: TurnbackFacilityState): boolean {
  const train = turnbackTrain(s, facility)
  if (!train) return false
  return s.signals.entries.some((signal) => signal.stationIdx === facility.stationIdx &&
    signal.dir === train.dir && signal.controlMode === 'closed')
}

export function canOperateTurnbackRoute(s: GameState, stationIdx: number): boolean {
  const facility = turnbackFacility(s, stationIdx)
  if (!facility || facility.route) return false
  const train = turnbackTrain(s, facility)
  if (!train || train.stopIdx !== stationIdx || s.time < train.turnbackReadyAt || train.hold !== 'none') return false
  if (train.turnbackPhase === 'platform') {
    return facility.sidingBlock.occupiedBy === null &&
      facility.sidingBlock.reservedBy === null &&
      switchAreaClear(s, stationIdx, train.id)
  }
  if (train.turnbackPhase === 'awaiting_out') {
    if (s.clock < (train.servicePlan?.departureAt ?? s.clock) - 50) return false
    return facility.sidingBlock.occupiedBy === train.id &&
      switchAreaClear(s, stationIdx, train.id) &&
      receivingPlatformClear(s, stationIdx, train.dir, train.id)
  }
  return false
}

export function operateTurnbackRoute(s: GameState, stationIdx: number): string | null {
  const facility = turnbackFacility(s, stationIdx)
  if (!facility) return null
  const train = turnbackTrain(s, facility)
  if (!train || !canOperateTurnbackRoute(s, stationIdx)) return null
  if (train.turnbackPhase === 'platform') {
    facility.sidingBlock.reservedBy = train.id
    facility.route = {
      kind: 'to_siding', trainId: train.id, dir: train.dir,
      releaseAt: s.time + ROUTE_SECONDS / TIME_SCALE,
    }
    train.turnbackPhase = 'entering'
    train.turnbackReadyAt = facility.route.releaseAt
    clearTrainSpecialControls(train)
    train.statusNote = '折返进路锁闭，驶入存放线'
    return `${train.num}号列车正驶入${s.line!.stations[stationIdx].name}存放线`
  }
  if (train.turnbackPhase === 'awaiting_out') {
    facility.route = {
      kind: 'to_mainline', trainId: train.id, dir: train.dir,
      releaseAt: s.time + ROUTE_SECONDS / TIME_SCALE,
    }
    train.turnbackPhase = 'exiting'
    train.turnbackReadyAt = facility.route.releaseAt
    train.statusNote = `折返进路锁闭，准备进入${train.dir === 0 ? '下行' : '上行'}正线`
    return `${s.line!.stations[stationIdx].name}存放线至${train.dir === 0 ? '下行' : '上行'}正线进路已建立`
  }
  return null
}

export function beginTurnback(s: GameState, train: TrainState, stationIdx: number, terminal = false) {
  train.turnbackAt = terminal ? null : stationIdx
  train.pax = 0
  train.speed = 0
  train.state = 'turnback'
  train.turnbackPhase = terminal ? 'terminal' : 'platform'
  train.turnbackReadyAt = s.time + (CLEAR_PASSENGERS_SECONDS + (terminal ? CHANGE_END_SECONDS : 0)) / TIME_SCALE
  train.statusNote = terminal ? '终点清客，车门开启' : '小交路终到清客，车门开启'
  train.stopIdx = stationIdx
  train.nextStopIdx = stationIdx
}

export function cancelTurnbackPlan(s: GameState, train: TrainState): boolean {
  if (train.turnbackPhase && train.turnbackPhase !== 'platform') return false
  const facility = train.turnbackAt === null ? undefined : turnbackFacility(s, train.turnbackAt)
  if (facility?.route?.trainId === train.id) return false
  if (facility?.sidingBlock.reservedBy === train.id) facility.sidingBlock.reservedBy = null
  train.turnbackAt = null
  train.turnbackPhase = null
  train.turnbackReadyAt = 0
  train.destinationIdx = terminalDestination(s, train.dir)
  train.scheduledShortTurn = false
  if (train.state === 'turnback') {
    train.state = 'dwell'
    train.dwellT = BASE_DWELL
    train.dwellTotal = BASE_DWELL
    train.statusNote = '已取消折返，恢复载客运行'
  } else {
    train.statusNote = train.fault
      ? '故障限速运行'
      : train.expressStops
        ? '大站车运行'
        : '正常运行'
  }
  return true
}

function finishTurnbackOnPlatform(s: GameState, train: TrainState) {
  train.state = 'dwell'
  train.turnbackPhase = null
  train.turnbackReadyAt = 0
  train.pos = stationStopPosition(s, train.stopIdx, train.dir)
  train.nextStopIdx = train.stopIdx
  train.dwellT = BASE_DWELL
  train.dwellTotal = BASE_DWELL
  train.departAt = s.clock
  train.lastArrival = s.time
  train.lastBoard = 0
  train.lastAlight = 0
  train.boardingCredit = 0
}

export function stepTurnbacks(s: GameState, log: (text: string, kind: 'info' | 'ok') => void, onPlatformArrival?: (train: TrainState) => void) {
  for (const train of s.trains) {
    if (train.turnbackPhase === 'terminal') {
      if (turnbackDoorsOpen(s, train)) continue
      train.statusNote = '终点清客完成，站台换端中'
      if (s.time < train.turnbackReadyAt || train.hold !== 'none') continue
      const dir = train.dir === 0 ? 1 : 0
      if (!receivingPlatformClear(s, train.stopIdx, dir, train.id)) {
        train.statusNote = '终点换端完成，等待对向站台腾空'
        continue
      }
      train.dir = dir
      clearTrainSpecialControls(train)
      planTurnbackDeparture(s, train, true)
      finishTurnbackOnPlatform(s, train)
      onPlatformArrival?.(train)
      const destination = s.line!.stations[train.destinationIdx].name
      train.statusNote = `终点站台换端完成，准备开往${destination}`
      log(`${train.num}号列车在${s.line!.stations[train.stopIdx].name}完成站台换端，终到${destination}`, 'ok')
      continue
    }
    if (train.turnbackPhase === 'platform' && s.time >= train.turnbackReadyAt) {
      train.statusNote = '清客完成，车门关闭，等待办理进存放线进路'
    }
  }
  for (const facility of s.turnbacks) {
    const route = facility.route
    if (!route || s.time < route.releaseAt) continue
    const train = s.trains.find((candidate) => candidate.id === route.trainId)
    if (!train) {
      facility.route = null
      facility.sidingBlock.occupiedBy = null
      facility.sidingBlock.reservedBy = null
      continue
    }
    if (train.hold !== 'none') continue
    if (route.kind === 'to_siding') {
      facility.route = null
      facility.sidingBlock.reservedBy = null
      facility.sidingBlock.occupiedBy = train.id
      train.dir = train.dir === 0 ? 1 : 0
      clearTrainSpecialControls(train)
      train.destinationIdx = terminalDestination(s, train.dir)
      train.scheduledShortTurn = false
      train.turnbackPhase = 'stored'
      train.turnbackReadyAt = s.time + CHANGE_END_SECONDS / TIME_SCALE
      planTurnbackDeparture(s, train, false)
      train.statusNote = `存放线占用，1分钟换端整备中，换端后终到${s.line!.stations[train.destinationIdx].name}`
      for (const signal of s.signals.departures) {
        if (signal.requestedBy === train.id) {
          signal.requestedBy = null
          signal.reason = null
          signal.aspect = 'red'
        }
      }
      log(`${train.num}号列车进入${s.line!.stations[facility.stationIdx].name}存放线，开始换端`, 'info')
      continue
    }
    facility.route = null
    facility.sidingBlock.occupiedBy = null
    train.turnbackAt = null
    finishTurnbackOnPlatform(s, train)
    onPlatformArrival?.(train)
    const destination = s.line!.stations[train.destinationIdx].name
    train.statusNote = `中间折返完成，准备${train.dir === 0 ? '下行' : '上行'}开往${destination}`
    log(`${train.num}号列车在${s.line!.stations[facility.stationIdx].name}完成中间折返，终到${destination}`, 'ok')
  }
  for (const train of s.trains) {
    if (train.turnbackPhase === 'stored' && s.time >= train.turnbackReadyAt) {
      clearTrainSpecialControls(train)
      train.turnbackPhase = 'awaiting_out'
      train.statusNote = `换端完成，等待办理至${train.dir === 0 ? '下行' : '上行'}正线进路`
    }
  }
  // 自动与人工办理共用同一入口，不能越过存放线、站台及道岔检查。
  for (const facility of s.turnbacks) {
    if (facility.controlMode !== 'auto' || automaticRouteControlBlocked(s, facility) || !canOperateTurnbackRoute(s, facility.stationIdx)) continue
    const message = operateTurnbackRoute(s, facility.stationIdx)
    if (message) log(`自动进路：${message}`, 'info')
  }
}

export function turnbackWaitingReason(s: GameState, facility: TurnbackFacilityState, train = turnbackTrain(s, facility)): string {
  if (!train) return '暂无折返任务'
  if (train.hold !== 'none') return '调度扣车未解除'
  if (facility.route?.trainId === train.id) return '进路锁闭，列车正在通过道岔'
  if (facility.controlMode === 'auto' && s.signals.entries.some((signal) => signal.stationIdx === facility.stationIdx &&
    signal.dir === train.dir && signal.controlMode === 'closed')) return '人工常闭信号生效，自动进路暂停'
  if (s.time < train.turnbackReadyAt) return train.turnbackPhase === 'platform' ? '站台清客中' : '存放线换端中'
  if (train.turnbackPhase === 'platform') {
    if (facility.sidingBlock.occupiedBy || facility.sidingBlock.reservedBy) return '等待存放线腾空'
    if (!switchAreaClear(s, facility.stationIdx, train.id)) return '等待道岔区列车出清'
  } else if (train.turnbackPhase === 'awaiting_out') {
    if (s.clock < (train.servicePlan?.departureAt ?? s.clock) - 50) return '等待运行图出线时刻'
    if (!switchAreaClear(s, facility.stationIdx, train.id)) return '等待道岔区列车出清'
    if (!receivingPlatformClear(s, facility.stationIdx, train.dir, train.id)) return '等待对向站台腾空'
  }
  return facility.controlMode === 'manual' ? '条件满足，等待人工办理进路' : '条件满足，将自动办理进路'
}

export function turnbackLocksSignal(
  s: GameState,
  signalType: 'entry' | 'departure',
  stationIdx: number,
  dir: Dir,
): boolean {
  return s.turnbacks.some((facility) => {
    if (!facility.route) return false
    if (stationIdx === facility.stationIdx) return true
    if (signalType !== 'departure') return false
    const n = s.line!.stations.length
    const previous = (facility.stationIdx - 1 + n) % n
    const next = (facility.stationIdx + 1) % n
    return (dir === 0 && stationIdx === previous) || (dir === 1 && stationIdx === next)
  })
}

export function turnbackSignalLockLabel(
  s: GameState,
  signalType: 'entry' | 'departure',
  stationIdx: number,
  dir: Dir,
): string | null {
  if (!turnbackLocksSignal(s, signalType, stationIdx, dir)) return null
  return '中间折返道岔进路锁闭'
}
