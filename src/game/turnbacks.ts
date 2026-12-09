import { BASE_DWELL, TIME_SCALE, TRAIN_LEN, TURNBACK_CHANGE_SECONDS, TURNBACK_CLEAR_SECONDS, TURNBACK_ROUTE_SECONDS } from './constants'
import { entrySignalCrossDistance, stationStopPosition } from './geometry'
import { turnbackStationIndexes } from './infrastructure'
import { assignServicePlan, directionCruise, nextShortTurnTarget, planTurnbackDeparture, shortTurnCycleActive, shortTurnDirAndTarget } from './servicePlan'
import type {
  Dir,
  GameState,
  TrainState,
  TurnbackFacilityState,
} from './types'

const ROUTE_SECONDS = TURNBACK_ROUTE_SECONDS
const CHANGE_END_SECONDS = TURNBACK_CHANGE_SECONDS
const CLEAR_PASSENGERS_SECONDS = TURNBACK_CLEAR_SECONDS
// 前后各留 60 秒。出线、停站和出清大约 1 分钟，后车按巡航距离还在制动区外；
// 前车也已离开近站。高峰被压到 1 分钟以内时，这个空当可能要等很久，
// 换端完成后最多再等 3 分钟，之后前后各留 40 秒即可出线，避免一直占着存放线。
const EXIT_BEHIND_SECONDS = 60
const EXIT_AHEAD_SECONDS = 60
const EXIT_RELAX_AFTER_SECONDS = 3 * 60
const EXIT_RELAX_GAP_SECONDS = 40
// 进存放线只锁闭约 20 秒。对向车已经贴到制动距离里时再等一下；再远就进存放线，
// 不要为了等更大的空当把车留在正线站台上。
const ENTER_SIDING_CLEAR_SECONDS = 40
// 存放线一时腾不出时，只在站台稍等。再占用下去会把同向列车挡在进站信号外。
const SIDING_PLATFORM_WAIT_SECONDS = 60
const PASSED_PLATFORM_M = 400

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

function signedFromStation(s: GameState, train: TrainState, stationIdx: number, dir: Dir): number {
  const stationPos = s.geo!.km[stationIdx]
  let distance = dir === 0 ? train.pos - stationPos : stationPos - train.pos
  if (s.line!.loop) {
    const total = s.geo!.total
    distance = ((distance + total / 2) % total + total) % total - total / 2
  }
  return distance
}

function sameDirectionGapSeconds(s: GameState, stationIdx: number, dir: Dir, selfId: string, ahead: boolean, protectedEntry = false, waitingTurnback = false): number {
  const cruise = Math.max(1, directionCruise(s, dir))
  let nearest = Infinity
  for (const train of s.trains) {
    if (train.id === selfId || train.state === 'out' || train.dir !== dir || train.depotMovement !== null) continue
    if (train.state === 'turnback' && ['entering', 'stored', 'awaiting_out', 'exiting'].includes(train.turnbackPhase ?? '')) continue
    if (!ahead && waitingTurnback && train.turnbackPhase === 'platform' && train.stopIdx === stationIdx && train.speed <= 0.01) continue
    const signed = signedFromStation(s, train, stationIdx, dir)
    // 只有信号已保护且列车在信号机前停稳，才能把它视为已受保护。
    if (!ahead && protectedEntry && signed < -entrySignalCrossDistance(s, stationIdx, dir) && train.speed <= 0.01) continue
    if (ahead) {
      if (signed <= PASSED_PLATFORM_M) continue
      nearest = Math.min(nearest, signed / cruise)
    } else {
      if (signed > PASSED_PLATFORM_M) continue
      nearest = Math.min(nearest, Math.max(0, -signed) / cruise)
    }
  }
  return nearest
}

// 下一列同向列车到达本站还要多少游戏秒。已经越过站台的车不计入。
function nearestApproachSeconds(s: GameState, stationIdx: number, dir: Dir, selfId: string, protectedEntry = false, waitingTurnback = false): number {
  return sameDirectionGapSeconds(s, stationIdx, dir, selfId, false, protectedEntry, waitingTurnback)
}

// 同向前车离开本站已经多久。刚越过站台、距离还很近的车由进站检查挡住。
function nearestAheadSeconds(s: GameState, stationIdx: number, dir: Dir, selfId: string): number {
  return sameDirectionGapSeconds(s, stationIdx, dir, selfId, true)
}

function keepReturnPlan(train: TrainState, trip: number) {
  if (!train.servicePlan) return
  train.servicePlan.trip = trip
  train.servicePlan.started = false
}

// 存放线一时腾不出时，不再占着正线站台。本班按当前时刻改开全程。
function continuePastTurnback(s: GameState, train: TrainState) {
  if (!cancelTurnbackPlan(s, train)) return false
  const trip = train.servicePlan?.trip ?? 1
  assignServicePlan(
    s, train, train.stopIdx, s.clock + BASE_DWELL,
    s.line!.loop ? 'loop' : 'full', BASE_DWELL,
  )
  keepReturnPlan(train, trip)
  train.statusNote = '存放线未腾空，本班继续开往终点'
  return true
}

function postponeReturnDeparture(s: GameState, train: TrainState) {
  const plan = train.servicePlan
  if (!plan || plan.kind !== 'return' || plan.departureAt >= s.clock) return
  const trip = plan.trip
  assignServicePlan(
    s, train, train.stopIdx, s.clock + ROUTE_SECONDS + BASE_DWELL,
    'return', BASE_DWELL,
  )
  keepReturnPlan(train, trip)
}

function exitGapNeeds(s: GameState, train: TrainState): { behind: number; ahead: number } {
  const waited = Math.max(0, (s.time - train.turnbackReadyAt) * TIME_SCALE)
  const relaxed = train.turnbackPhase === 'awaiting_out' && waited >= EXIT_RELAX_AFTER_SECONDS
  return {
    behind: relaxed ? EXIT_RELAX_GAP_SECONDS : EXIT_BEHIND_SECONDS,
    ahead: relaxed ? EXIT_RELAX_GAP_SECONDS : EXIT_AHEAD_SECONDS,
  }
}

function automaticRouteControlBlocked(s: GameState, facility: TurnbackFacilityState): boolean {
  const train = turnbackTrain(s, facility)
  if (!train || train.turnbackPhase !== 'platform') return false
  return s.signals.entries.some((signal) => signal.stationIdx === facility.stationIdx &&
    signal.dir === train.dir && signal.controlMode === 'closed')
}

function manualEntryClosed(s: GameState, stationIdx: number, dir: Dir): boolean {
  return s.signals.entries.some((signal) => signal.stationIdx === stationIdx &&
    signal.dir === dir && signal.controlMode === 'closed')
}

function stationHasManualClosure(s: GameState, stationIdx: number): boolean {
  return ([0, 1] as Dir[]).some((dir) => manualEntryClosed(s, stationIdx, dir))
}

function stationClearOfOtherTrains(s: GameState, stationIdx: number, trainId: string): boolean {
  return s.trains.every((train) => {
    if (train.id === trainId || train.state === 'out' || train.depotMovement !== null ||
      (train.state === 'turnback' && ['stored', 'awaiting_out'].includes(train.turnbackPhase ?? ''))) return true
    if (train.stopIdx !== stationIdx) return true
    let distance = Math.abs(train.pos - s.geo!.km[stationIdx])
    if (s.line!.loop) distance = Math.min(distance, s.geo!.total - distance)
    return distance >= TRAIN_LEN + 20
  })
}

function approachClear(s: GameState, stationIdx: number, dir: Dir, trainId: string, seconds: number, occupiedPlatform = false, waitingTurnback = false): boolean {
  const signal = s.signals.entries.find((entry) => entry.stationIdx === stationIdx && entry.dir === dir)
  // 待入存放线的车本身占着站台时，同向后车已被正常站台占用信号挡住；
  // 允许它先驶离站台，否则双方会互相等待。不能忽略仍在移动的列车。
  const waitingOnPlatform = waitingTurnback && s.trains.some((train) => train.id !== trainId &&
    train.dir === dir && train.stopIdx === stationIdx && train.turnbackPhase === 'platform')
  const protectedEntry = (manualEntryClosed(s, stationIdx, dir) && stationClearOfOtherTrains(s, stationIdx, trainId)) ||
    ((occupiedPlatform || waitingOnPlatform) && signal?.aspect === 'red')
  return nearestApproachSeconds(s, stationIdx, dir, trainId, protectedEntry, waitingTurnback) >= seconds
}

export function canOperateTurnbackRoute(s: GameState, stationIdx: number): boolean {
  const facility = turnbackFacility(s, stationIdx)
  if (!facility || facility.route) return false
  const train = turnbackTrain(s, facility)
  if (!train || train.stopIdx !== stationIdx || s.time < train.turnbackReadyAt || train.hold !== 'none') return false
  if (train.turnbackPhase === 'platform') {
    const exitDir: Dir = train.dir === 0 ? 1 : 0
    return facility.sidingBlock.occupiedBy === null &&
      facility.sidingBlock.reservedBy === null &&
      switchAreaClear(s, stationIdx, train.id) &&
      receivingPlatformClear(s, stationIdx, exitDir, train.id) &&
      ([0, 1] as Dir[]).every((dir) => approachClear(s, stationIdx, dir, train.id, ENTER_SIDING_CLEAR_SECONDS, dir === train.dir))
  }
  if (train.turnbackPhase === 'awaiting_out') {
    if (s.clock < (train.servicePlan?.departureAt ?? s.clock) - 50) return false
    const gap = exitGapNeeds(s, train)
    const allowWaitingTurnback = !stationHasManualClosure(s, stationIdx)
    return facility.sidingBlock.occupiedBy === train.id &&
      switchAreaClear(s, stationIdx, train.id) &&
      receivingPlatformClear(s, stationIdx, train.dir, train.id) &&
      ([0, 1] as Dir[]).every((dir) => approachClear(s, stationIdx, dir, train.id, gap.behind, false,
        dir !== train.dir && allowWaitingTurnback)) &&
      nearestAheadSeconds(s, stationIdx, train.dir, train.id) >= gap.ahead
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
  train.shortTurnCycleTarget = null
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
    const pair = shortTurnDirAndTarget(s)
    const finishing = train.turnbackPhase === 'stored' || train.turnbackPhase === 'awaiting_out' || train.turnbackPhase === 'exiting'
    const waitingAfterTurn = train.turnbackPhase === null && train.state === 'dwell' && train.servicePlan?.started === false
    if (pair && train.shortTurnCycleTarget != null && train.scheduledShortTurn && (finishing || waitingAfterTurn) &&
      !shortTurnCycleActive(s, train.originDepot, s.clock)) {
      train.shortTurnCycleTarget = null
      train.scheduledShortTurn = false
      train.destinationIdx = terminalDestination(s, train.dir)
      if (waitingAfterTurn) train.turnbackAt = null
      const trip = train.servicePlan?.trip ?? 1
      const departureAt = Math.max(s.clock, train.servicePlan?.departureAt ?? s.clock)
      assignServicePlan(s, train, train.stopIdx, departureAt, 'return', BASE_DWELL)
      keepReturnPlan(train, trip)
      train.statusNote = `高峰结束，本次折返后开往${s.line!.stations[train.destinationIdx].name}`
    }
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
      const facility = train.turnbackAt === null ? undefined : turnbackFacility(s, train.turnbackAt)
      const sidingBusy = !!facility && (
        facility.sidingBlock.occupiedBy !== null ||
        facility.sidingBlock.reservedBy !== null ||
        facility.route !== null
      )
      const waitedGame = (s.time - train.turnbackReadyAt) * TIME_SCALE
      const occupant = facility?.sidingBlock.occupiedBy
        ? s.trains.find((other) => other.id === facility.sidingBlock.occupiedBy) : null
      const conflictingPlatform = s.trains.some((other) => other.id !== train.id && other.dir !== train.dir &&
        other.stopIdx === train.stopIdx && other.turnbackPhase === 'platform')
      const blocksExit = !!occupant && occupant.dir === train.dir
      const giveUpSiding = waitedGame >= SIDING_PLATFORM_WAIT_SECONDS &&
        (conflictingPlatform || blocksExit || (!train.plannedCycle && sidingBusy))
      if (facility && facility.controlMode === 'auto' && giveUpSiding) {
        if (continuePastTurnback(s, train)) {
          log(`${train.num}号列车在${s.line!.stations[train.stopIdx].name}改为继续开往终点，存放线仍被占用`, 'info')
        }
      } else {
        train.statusNote = '清客完成，车门关闭，等待办理进存放线进路'
      }
    }
    if (train.turnbackPhase === 'stored' || train.turnbackPhase === 'awaiting_out') {
      postponeReturnDeparture(s, train)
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
      const nextTarget = nextShortTurnTarget(s, train, facility.stationIdx)
      train.shortTurnCycleTarget = nextTarget === null ? null : train.shortTurnCycleTarget ?? facility.stationIdx
      train.dir = train.dir === 0 ? 1 : 0
      clearTrainSpecialControls(train)
      train.destinationIdx = nextTarget ?? terminalDestination(s, train.dir)
      train.scheduledShortTurn = nextTarget !== null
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
    train.turnbackAt = train.scheduledShortTurn ? train.destinationIdx : null
    const trip = train.servicePlan?.trip ?? 1
    assignServicePlan(
      s, train, facility.stationIdx, s.clock + BASE_DWELL,
      s.line!.loop ? 'loop' : train.scheduledShortTurn ? 'short' : 'return', BASE_DWELL,
    )
    keepReturnPlan(train, trip)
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
  if (facility.controlMode === 'auto' && automaticRouteControlBlocked(s, facility)) return '人工常闭信号生效，自动进路暂停'
  if (s.time < train.turnbackReadyAt) return train.turnbackPhase === 'platform' ? '站台清客中' : '存放线换端中'
  if (train.turnbackPhase === 'platform') {
    if (facility.sidingBlock.occupiedBy || facility.sidingBlock.reservedBy) return '等待存放线腾空'
    if (!switchAreaClear(s, facility.stationIdx, train.id)) return '等待道岔区列车出清'
    const exitDir: Dir = train.dir === 0 ? 1 : 0
    if (!receivingPlatformClear(s, facility.stationIdx, exitDir, train.id)) return '等待对向站台腾空'
    if (([0, 1] as Dir[]).some((dir) => !approachClear(s, facility.stationIdx, dir, train.id, ENTER_SIDING_CLEAR_SECONDS, dir === train.dir))) {
      return '等待正线列车通过后再办理进路'
    }
  } else if (train.turnbackPhase === 'awaiting_out') {
    if (s.clock < (train.servicePlan?.departureAt ?? s.clock) - 50) return '等待运行图出线时刻'
    if (!switchAreaClear(s, facility.stationIdx, train.id)) return '等待道岔区列车出清'
    if (!receivingPlatformClear(s, facility.stationIdx, train.dir, train.id)) return '等待对向站台腾空'
    const gap = exitGapNeeds(s, train)
    const allowWaitingTurnback = !stationHasManualClosure(s, facility.stationIdx)
    if (([0, 1] as Dir[]).some((dir) => !approachClear(s, facility.stationIdx, dir, train.id, gap.behind, false,
      dir !== train.dir && allowWaitingTurnback))) {
      return '等待正线留出间隔'
    }
    if (nearestAheadSeconds(s, facility.stationIdx, train.dir, train.id) < gap.ahead) {
      return '等待前车拉开间隔'
    }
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
    if (stationIdx === facility.stationIdx) {
      // 入站信号只保护当前道岔接入的方向；另一方向仍由正线占用和人工控制决定。
      return signalType === 'departure' || facility.route.dir === dir
    }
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
