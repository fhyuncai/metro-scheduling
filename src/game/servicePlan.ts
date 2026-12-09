import { BASE_DWELL, DEPOT_APPROACH, INTERCHANGE_DWELL, MAX_SUBSTEP, SHIFT_START, TERMINUS_DWELL, TIME_SCALE, TRAIN_MOVE_SCALE, TURNBACK_CHANGE_SECONDS, TURNBACK_CLEAR_SECONDS, TURNBACK_ROUTE_SECONDS } from './constants'
import { stationStopPosition } from './geometry'
import { defaultPeakTurnbackStation, shortTurnBounds } from './infrastructure'
import { effectiveDepotHeadwayMin, headwayMin, peakWindowAt, strategyHeadwayMin } from './scenarios'
import { reachedStoppingPoint, speedTowardLimit, stationBrakeSpeed } from './trainMotion'
import type { DepotDispatchPlan, DepotId, Dir, GameState, TrainServicePlan, TrainState } from './types'

// 方向运行速度。未单独设置时用线路设计速度。
export function directionCruise(s: GameState, dir: Dir): number {
  const chosen = s.dirCruise?.[dir]
  return chosen && chosen > 0 ? chosen : s.line!.cruise
}

export const DIR_CRUISE_KMH = [40, 60, 80, 100, 120, 160]

// 所有计划时刻使用运营时钟秒；倍率只在估算现有物理模型时换算一次。
const runningTimeCache = new Map<string, number>()

export function plannedRunSeconds(s: GameState, distance: number): number {
  const key = `${s.line!.cruise}:${distance.toFixed(3)}`
  const cached = runningTimeCache.get(key)
  if (cached !== undefined) return cached
  const { elapsed } = simulateRun(s.line!.cruise, distance, Infinity)
  const result = elapsed * TIME_SCALE
  runningTimeCache.set(key, result)
  return result
}

export function stationDwellSeconds(s: GameState, stationIdx: number): number {
  if (!s.line!.loop && (stationIdx === 0 || stationIdx === s.stations.length - 1)) return TERMINUS_DWELL
  return s.line!.stations[stationIdx].tr.length ? INTERCHANGE_DWELL : BASE_DWELL
}

function headwayAtClock(s: GameState, depotId: DepotId, clock: number): number {
  const strategy = s.depots[depotId].dispatchStrategy ?? s.headwayStrategy
  return strategy === 'default' && (s.line!.loop || shortTurnDirAndTarget(s))
    ? OFFPEAK_REF_HEADWAY_MIN : strategyHeadwayMin(strategy, headwayMin(s.cfg!.scenarioId, clock))
}

export function shortTurnDirAndTarget(s: GameState): { dir: Dir; target: number; other: Dir } | null {
  if (s.line!.loop) return null
  const dir: Dir = defaultPeakTurnbackStation(s.line!, 0) !== null ? 0 : 1
  const target = defaultPeakTurnbackStation(s.line!, dir)
  if (target === null) return null
  return { dir, target, other: dir === 0 ? 1 : 0 }
}

export function sectionHeadwayMin(
  s: GameState,
  stationIdx: number,
  dir: Dir,
  _tripKind?: TrainServicePlan['kind'],
): number {
  const pair = shortTurnDirAndTarget(s)
  if (!pair) return depotServiceHeadwayMinAt(s, dir, s.clock)
  const bounds = shortTurnBounds(s.line!)
  const covers = (origin: Dir) => bounds
    ? stationIdx >= bounds[0] && stationIdx <= bounds[1]
    : origin === 0 ? stationIdx <= pair.target : stationIdx >= pair.target
  const services = ([0, 1] as Dir[]).flatMap((origin) => {
    if (!covers(origin)) return []
    const service = shortTurnServiceFor(s, origin, s.clock, s.clock)
    return service ? [service] : []
  })
  if (services.length) return Math.min(...services.map((service) => service.innerMin))
  return shortTurnServiceFor(s, dir, s.clock, s.clock)?.outerMin ?? headwayAtClock(s, dir, s.clock)
}

// 存放线从清客结束、进路办理起占用，到出线进路走完释放。
// 清客 20 + 进线 20 + 换端 60 + 出线 20 = 120 游戏秒（相对到达）。
export const SIDING_HOLD_SECONDS = TURNBACK_ROUTE_SECONDS + TURNBACK_CHANGE_SECONDS + TURNBACK_ROUTE_SECONDS
export const SIDING_RELEASE_AFTER_ARRIVAL = TURNBACK_CLEAR_SECONDS + SIDING_HOLD_SECONDS
// 驶入存放线后，站台发车在换端、出线，再按普通站停站之后。
export const RETURN_DEPARTURE_AFTER_ENTER_SECONDS = TURNBACK_CHANGE_SECONDS + TURNBACK_ROUTE_SECONDS + BASE_DWELL

export function depotApproachDistance(s: GameState, depotId: DepotId): number {
  const origin = s.depots[depotId].stationIdx
  const dir: Dir = depotId
  const spawn = depotId === 0
    ? -DEPOT_APPROACH
    : s.line!.loop
      ? s.geo!.km[origin] + DEPOT_APPROACH
      : s.geo!.total + DEPOT_APPROACH
  return Math.abs(spawn - stationStopPosition(s, origin, dir))
}

export function sectionRunDistance(s: GameState, fromIdx: number, toIdx: number, dir: Dir): number {
  let distance = Math.abs(stationStopPosition(s, toIdx, dir) - stationStopPosition(s, fromIdx, dir))
  if (s.line!.loop && Math.abs(toIdx - fromIdx) > 1) distance = s.geo!.total - distance
  return distance
}

export function predictStationArrival(
  s: GameState,
  fromIdx: number,
  dir: Dir,
  departureAt: number,
  toIdx: number,
): number {
  const n = s.stations.length
  let at = departureAt
  let prev = fromIdx
  for (let guard = 0; guard < n; guard++) {
    if (prev === toIdx) return at
    const next = (prev + (dir === 0 ? 1 : -1) + n) % n
    at += plannedRunSeconds(s, sectionRunDistance(s, prev, next, dir))
    if (next === toIdx) return at
    at += stationDwellSeconds(s, next)
    prev = next
  }
  return at
}

// 计划整备取开局运行图的 3 个运营分钟。实车回库仍按随机整备。
const PLANNED_TURNAROUND_SECONDS = 3 * 60
// 全程只比运用车少一两列时仍跑全程。再少才开小交路，避免外段间隔放大一倍却几乎换不来内段收益。
const SHORT_TURN_EXTRA_TRAINS = 2
// 默认策略平峰参考间隔（7 分钟）。
const OFFPEAK_REF_HEADWAY_MIN = 7
const OPENING_ALIGN_CUTOFF_CLOCK = 5 * 3600 + 50 * 60
const roundTripCache = new Map<string, number>()
const shortCycleCache = new Map<string, number>()
const turnbackOffsetCache = new Map<string, {
  shortApproach: number
  farApproach: number
  shortOriginToTb: number
  farOriginToTb: number
  delta: number
}>()

export function turnbackTimingOffset(s: GameState, shortDir: Dir, target: number) {
  const key = `${s.line!.id}:${shortDir}:${target}`
  const cached = turnbackOffsetCache.get(key)
  if (cached !== undefined) return cached
  const farDir: Dir = shortDir === 0 ? 1 : 0
  const shortOrigin = s.depots[shortDir].stationIdx
  const farOrigin = s.depots[farDir].stationIdx
  const shortApproach = plannedRunSeconds(s, depotApproachDistance(s, shortDir)) + TERMINUS_DWELL
  const farApproach = plannedRunSeconds(s, depotApproachDistance(s, farDir)) + TERMINUS_DWELL
  const shortOriginToTb = predictStationArrival(s, shortOrigin, shortDir, 0, target) +
    TURNBACK_CLEAR_SECONDS + TURNBACK_ROUTE_SECONDS + RETURN_DEPARTURE_AFTER_ENTER_SECONDS
  const farOriginToTb = predictStationArrival(s, farOrigin, farDir, 0, target) + stationDwellSeconds(s, target)
  const delta = (shortApproach + shortOriginToTb) - (farApproach + farOriginToTb)
  const result = { shortApproach, farApproach, shortOriginToTb, farOriginToTb, delta }
  turnbackOffsetCache.set(key, result)
  return result
}

function terminalLegSeconds(s: GameState, dir: Dir): number {
  const origin = s.depots[dir].stationIdx
  const terminal = dir === 0 ? s.stations.length - 1 : 0
  const far: DepotId = dir === 0 ? 1 : 0
  const approach = plannedRunSeconds(s, depotApproachDistance(s, dir))
  const inbound = plannedRunSeconds(s, depotApproachDistance(s, far))
  const run = predictStationArrival(s, origin, dir, 0, terminal)
  return approach + TERMINUS_DWELL + run + TERMINUS_DWELL + inbound + PLANNED_TURNAROUND_SECONDS
}

// 一列全程车从一端车库发出，到在对端整备好再发出，再跑回来，才完成一次周转。
export function fullRoundTripSeconds(s: GameState): number {
  const key = s.line!.id
  const cached = roundTripCache.get(key)
  if (cached !== undefined) return cached
  const result = terminalLegSeconds(s, 0) + terminalLegSeconds(s, 1)
  roundTripCache.set(key, result)
  return result
}

export function shortTurnCycleSeconds(s: GameState, dir: Dir, target: number): number {
  const key = `${s.line!.id}:${dir}:${target}`
  const cached = shortCycleCache.get(key)
  if (cached !== undefined) return cached
  const origin = s.depots[dir].stationIdx
  const approach = plannedRunSeconds(s, depotApproachDistance(s, dir))
  const outbound = predictStationArrival(s, origin, dir, 0, target)
  const backDir: Dir = dir === 0 ? 1 : 0
  const back = predictStationArrival(s, target, backDir, 0, origin)
  const inbound = plannedRunSeconds(s, depotApproachDistance(s, dir))
  const reverse = TURNBACK_CLEAR_SECONDS + TURNBACK_ROUTE_SECONDS + RETURN_DEPARTURE_AFTER_ENTER_SECONDS
  const result = approach + TERMINUS_DWELL + outbound + reverse + back + TERMINUS_DWELL + inbound + PLANNED_TURNAROUND_SECONDS
  shortCycleCache.set(key, result)
  return result
}

// 运用车按全程周转维持不了该方向的目标间隔时，必须开小交路。
export function fleetNeedsShortTurn(s: GameState, dir: Dir, headwayMin: number, clock: number): boolean {
  if (s.line!.loop || clock >= s.endAt || !(headwayMin > 0)) return false
  if (defaultPeakTurnbackStation(s.line!, dir) === null) return false
  return fullRoundTripSeconds(s) > (s.line!.fleet.service + SHORT_TURN_EXTRA_TRAINS) * headwayMin * 60
}

// 区间车只在场景时刻表定义的高峰时段投放，手动平峰始终不开区间车。
export function scheduledShortTurns(s: GameState, dir: Dir, headwayMin: number, clock: number): boolean {
  if (s.line!.loop || clock >= s.endAt || !(headwayMin > 0)) return false
  if (defaultPeakTurnbackStation(s.line!, dir) === null) return false
  if (!peakWindowAt(s.cfg!.scenarioId, clock)) return false
  const strategy = s.depots[dir].dispatchStrategy ?? s.headwayStrategy
  return strategy !== 'offpeak'
}

// 高峰结束后，在下一次中间折返完成时终止区间循环。
export function shortTurnCycleActive(s: GameState, dir: Dir, clock: number): boolean {
  const strategy = s.depots[dir].dispatchStrategy ?? s.headwayStrategy
  return scheduledShortTurns(s, dir, headwayAtClock(s, dir, clock), clock) &&
    strategy !== 'offpeak'
}

export function shortTurnContinuation(s: GameState, stationIdx: number, clock: number, originDepot?: DepotId): number | null {
  const bounds = shortTurnBounds(s.line!)
  const pair = shortTurnDirAndTarget(s)
  if (!bounds || !pair || !shortTurnCycleActive(s, originDepot ?? pair.dir, clock)) return null
  if (stationIdx === bounds[0]) return bounds[1]
  if (stationIdx === bounds[1]) return bounds[0]
  return null
}

export function nextShortTurnTarget(s: GameState, train: TrainState, stationIdx: number): number | null {
  return train.scheduledShortTurn || train.shortTurnCycleTarget != null
    ? shortTurnContinuation(s, stationIdx, s.clock, train.originDepot) : null
}

// 根据理论运行、停站和两端换端时间预先核算固定车底，不查询运行中的列车。
export function plannedFleetRequirements(s: GameState, legacy = false): { full: [number, number]; short: [number, number] } {
  const pair = shortTurnDirAndTarget(s)
  const headways = ([0, 1] as DepotId[]).map((dir) => {
    const strategy = s.depots[dir].dispatchStrategy ?? s.headwayStrategy
    return (legacy || strategy === 'default' ? (pair || s.line!.loop ? OFFPEAK_REF_HEADWAY_MIN : 3)
      : strategyHeadwayMin(strategy, OFFPEAK_REF_HEADWAY_MIN)) * 60
  })
  if (s.line!.loop) {
    let cycle = 0
    for (let i = 0; i < s.stations.length; i++) {
      const next = (i + 1) % s.stations.length
      cycle += plannedRunSeconds(s, sectionRunDistance(s, i, next, 0)) + stationDwellSeconds(s, next)
    }
    return { full: [Math.max(1, Math.ceil(cycle / headways[0])), Math.max(1, Math.ceil(cycle / headways[1]))], short: [0, 0] }
  }
  // 预留较长整备时间，避免少量长整备把本来可按图运行的车库卡住。
  const fullWork = ([0, 1] as Dir[]).map((dir) => (terminalLegSeconds(s, dir) + (legacy ? 0 : 15 * 60)) / headways[dir])
  const fullTotal = Math.ceil(fullWork[0] + fullWork[1])
  const full0 = Math.max(1, Math.min(fullTotal - 1, Math.round(fullTotal * fullWork[0] / (fullWork[0] + fullWork[1]))))
  const full: [number, number] = [full0, fullTotal - full0]
  const short: [number, number] = [0, 0]
  if (pair) {
    const bounds = shortTurnBounds(s.line!)
    if (bounds) {
      const cycle = predictStationArrival(s, bounds[0], 0, 0, bounds[1]) + predictStationArrival(s, bounds[1], 1, 0, bounds[0]) +
        2 * (SIDING_RELEASE_AFTER_ARRIVAL + BASE_DWELL)
      const headway = Math.min(...headways)
      const total = Math.max(2, Math.ceil((cycle - 3) / headway))
      short[0] = Math.ceil(total / 2)
      short[1] = Math.floor(total / 2)
    } else {
      for (const dir of [0, 1] as Dir[]) {
        const target = defaultPeakTurnbackStation(s.line!, dir)!
        short[dir] = Math.max(1, Math.ceil((shortTurnCycleSeconds(s, dir, target) - 3) / headways[dir]))
      }
    }
  }
  return { full, short }
}

interface ShortTurnService {
  dir: Dir
  target: number
  innerMin: number
  outerMin: number
  reverseMin: number
}

function shortTurnServiceFor(s: GameState, dir: Dir, shortClock: number, farClock: number): ShortTurnService | null {
  const target = defaultPeakTurnbackStation(s.line!, dir)
  if (target === null) return null
  const other: Dir = dir === 0 ? 1 : 0
  const headway = headwayAtClock(s, dir, shortClock)
  if (!scheduledShortTurns(s, dir, headway, shortClock)) return null
  const strategy = s.depots[dir].dispatchStrategy ?? s.headwayStrategy
  const fleet = Math.max(1, s.line!.fleet.service)
  const innerFleetMin = (fullRoundTripSeconds(s) + shortTurnCycleSeconds(s, dir, target)) / 2 / fleet / 60
  const innerSidingMin = (SIDING_RELEASE_AFTER_ARRIVAL + 20) / 2 / 60
  // 默认运行图全天采用全程 7 分钟、区间 3.5 分钟。
  const innerMin = strategy === 'default'
    ? Math.max(OFFPEAK_REF_HEADWAY_MIN / 2, innerFleetMin, innerSidingMin)
    : headway / 2
  const outerMin = innerMin * 2
  const farHeadway = headwayAtClock(s, other, farClock)
  const reverseMin = Math.max(farHeadway, outerMin)
  return { dir, target, innerMin, outerMin, reverseMin }
}

export function shortTurnServiceAt(s: GameState, shortClock: number, farClock = shortClock): ShortTurnService | null {
  const pair = shortTurnDirAndTarget(s)
  return pair ? shortTurnServiceFor(s, pair.dir, shortClock, farClock) : null
}

export function shortTurnService(s: GameState): ShortTurnService | null {
  return shortTurnServiceAt(s, s.clock, s.clock)
}

export function depotServiceHeadwayMinAt(s: GameState, depotId: DepotId, clock: number): number {
  const pair = shortTurnDirAndTarget(s)
  if (!pair) return headwayAtClock(s, depotId, clock)
  const service = shortTurnServiceFor(s, depotId, clock, clock)
  const window = peakWindowAt(s.cfg!.scenarioId, clock)
  const completed = shortTurnBounds(s.line!) && window &&
    s.depots[depotId].shortTurnWindowStart === window.start && s.depots[depotId].plannedShortRemaining === 0
  return service ? completed ? service.outerMin : service.innerMin : headwayAtClock(s, depotId, clock)
}

export function depotServiceHeadwayMin(s: GameState, depotId: DepotId): number {
  return depotServiceHeadwayMinAt(s, depotId, s.clock)
}

export function initialDepotFleetCounts(s: GameState): [number, number] {
  const total = s.line!.fleet.service + s.line!.fleet.reserve
  const planned = plannedFleetRequirements(s)
  const required0 = planned.full[0] + planned.short[0]
  const required1 = planned.full[1] + planned.short[1]
  if (required0 + required1 <= total) {
    const spare = total - required0 - required1
    return [required0 + Math.ceil(spare / 2), required1 + Math.floor(spare / 2)]
  }
  const pair = shortTurnDirAndTarget(s)
  if (!pair) {
    const first = Math.ceil(total / 2)
    return [first, total - first]
  }
  const farShare = terminalLegSeconds(s, pair.dir) / (fullRoundTripSeconds(s) + shortTurnCycleSeconds(s, pair.dir, pair.target))
  const farCount = Math.min(
    total - 2,
    Math.max(2, Math.round(s.line!.fleet.service * farShare) + Math.floor(s.line!.fleet.reserve / 2)),
  )
  return pair.dir === 0 ? [total - farCount, farCount] : [farCount, total - farCount]
}

export function computeNextDepotDispatchClock(
  s: GameState,
  depotId: DepotId,
  lastDispatchClock: number,
  shortReturnSlots?: number[],
): number {
  const gapSeconds = (at: number) => depotServiceHeadwayMinAt(s, depotId, at) * 60
  const initial = gapSeconds(lastDispatchClock)
  let target = lastDispatchClock + initial
  if (Math.abs(gapSeconds(target) - initial) >= 1e-4) {
    let lo = lastDispatchClock
    let hi = lastDispatchClock + 40 * 60
    for (let i = 0; i < 56; i++) {
      const mid = (lo + hi) / 2
      if (mid >= lastDispatchClock + gapSeconds(mid)) hi = mid
      else lo = mid
    }
    const guess = Math.max(hi, lastDispatchClock + gapSeconds(hi))
    if (guess + 1e-3 >= lastDispatchClock + gapSeconds(guess)) {
      target = guess
    } else {
      let cursor = lastDispatchClock
      const limit = lastDispatchClock + 40 * 60
      while (cursor < limit) {
        const need = lastDispatchClock + gapSeconds(cursor)
        if (cursor + 1e-6 >= need) { target = cursor; break }
        cursor = need > cursor ? Math.min(need, cursor + 30) : cursor + 0.6
      }
      if (cursor >= limit) target = limit
    }
  }
  const pair = shortTurnDirAndTarget(s)
  // 双端均投放区间车，不能再用单端折返预测反复移动另一端的全程车。
  if (shortTurnBounds(s.line!)) return target
  if (!pair || depotId !== pair.other || !shortReturnSlots?.length || target >= s.endAt) return target
  const shortStrategy = s.depots[pair.dir].dispatchStrategy ?? s.headwayStrategy
  const farStrategy = s.depots[pair.other].dispatchStrategy ?? s.headwayStrategy
  const timing = turnbackTimingOffset(s, pair.dir, pair.target)
  const shortClock = shortStrategy === 'default' && farStrategy === 'default'
    ? Math.max(SHIFT_START, target - timing.delta)
    : target
  const service = shortTurnServiceAt(s, shortClock, target)
  if (!service) return target
  const H = service.reverseMin * 60
  const passTb = target + timing.farApproach + timing.farOriginToTb
  let err: number | null = null
  for (let i = 1; i < shortReturnSlots.length; i++) {
    const prev = shortReturnSlots[i - 1]
    const next = shortReturnSlots[i]
    if (passTb >= prev && passTb <= next && next - prev <= H * 1.6) {
      err = (prev + next) / 2 - passTb
      break
    }
  }
  if (err === null) {
    const anchor = passTb < shortReturnSlots[0] ? shortReturnSlots[0] : shortReturnSlots[shortReturnSlots.length - 1]
    const offset = ((passTb - anchor) % H + H) % H
    err = H / 2 - offset
  }
  if (Math.abs(err) <= 2) return target
  if (lastDispatchClock < OPENING_ALIGN_CUTOFF_CLOCK) {
    const forward = ((err % H) + H) % H
    return target + Math.min(forward, 0.45 * H)
  }
  return target + Math.max(-0.15 * H, Math.min(0.25 * H, err))
}

// 投放期间全程与区间交替；区间配齐后的第一班全程仍接在半个间隔之后。
export function alignShortTurnDispatchClock(
  s: GameState, depotId: DepotId, last: number, target: number,
  lastShort: boolean, shortPending: boolean,
): number {
  const bounds = shortTurnBounds(s.line!)
  const service = shortTurnServiceFor(s, depotId, last, last)
  if (!bounds || !service || (!shortPending && !lastShort)) return target
  return lastShort && !shortPending ? last + service.innerMin * 60 : target
}

// 运行图与开局回放使用正线仿真的制动曲线和到标条件，计入低速对标的时间。
function simulateRun(cruise: number, distance: number, limitTime: number) {
  let remaining = Math.max(0, distance)
  let speed = 0
  let elapsed = 0
  while (remaining > 0 && elapsed + 1e-9 < limitTime && elapsed < 7200) {
    const step = Math.min(MAX_SUBSTEP, limitTime - elapsed)
    const limit = Math.min(cruise, stationBrakeSpeed(remaining, step))
    speed = speedTowardLimit(speed, limit, step)
    const advance = speed * step * TRAIN_MOVE_SCALE
    elapsed += step
    if (reachedStoppingPoint(remaining, advance, speed)) return { covered: distance, speed: 0, elapsed }
    remaining -= advance
  }
  return { covered: Math.max(0, distance - remaining), speed, elapsed }
}

export function integrateRunProgress(cruise: number, distance: number, elapsedGameSeconds: number) {
  const { covered, speed } = simulateRun(cruise, distance, elapsedGameSeconds / TIME_SCALE)
  return { covered, speed }
}

function readyGameClock(s: GameState, realReady: number): number {
  return s.clock + (realReady - s.time) * TIME_SCALE
}

// 存放线下次可以办理进线的游戏时钟。已经过去则小于当前时刻。
export function turnbackSidingFreeAt(s: GameState, stationIdx: number, desiredStart?: number): number {
  const spans: { needAt: number; hold: number }[] = []
  for (const train of s.trains) {
    if (train.state === 'out' || train.toDepot) continue
    if (train.scheduledShortTurn && train.turnbackAt === stationIdx && train.turnbackPhase == null) {
      const arrival = plannedArrivalAt(train, stationIdx)
      if (arrival === null) continue
      spans.push({ needAt: arrival + TURNBACK_CLEAR_SECONDS, hold: SIDING_HOLD_SECONDS })
      continue
    }
    if (train.turnbackAt !== stationIdx && train.stopIdx !== stationIdx) continue
    if (train.turnbackPhase === 'platform') {
      spans.push({ needAt: readyGameClock(s, train.turnbackReadyAt), hold: SIDING_HOLD_SECONDS })
    } else if (train.turnbackPhase === 'entering') {
      const enterAt = readyGameClock(s, train.turnbackReadyAt)
      spans.push({ needAt: enterAt - TURNBACK_ROUTE_SECONDS, hold: SIDING_HOLD_SECONDS })
    } else if (train.turnbackPhase === 'stored' || train.turnbackPhase === 'awaiting_out') {
      const depart = train.servicePlan?.departureAt ?? readyGameClock(s, train.turnbackReadyAt) + TURNBACK_ROUTE_SECONDS + TURNBACK_CLEAR_SECONDS
      const freeAt = depart - TURNBACK_CLEAR_SECONDS
      spans.push({ needAt: freeAt, hold: 0 })
    } else if (train.turnbackPhase === 'exiting') {
      const facility = s.turnbacks.find((item) => item.stationIdx === stationIdx)
      const release = facility?.route?.trainId === train.id ? readyGameClock(s, facility.route.releaseAt) : s.clock
      spans.push({ needAt: release, hold: 0 })
    }
  }
  const occupiedUntil = desiredStart === undefined ? -Infinity : Math.max(-Infinity, ...spans.filter((span) => span.hold === 0).map((span) => span.needAt))
  let free = occupiedUntil
  let candidate = Math.max(desiredStart ?? -Infinity, occupiedUntil)
  spans.sort((a, b) => a.needAt - b.needAt)
  for (const span of spans) {
    if (desiredStart !== undefined && span.hold === 0) continue
    const start = Math.max(span.needAt, free)
    free = start + span.hold
    if (desiredStart !== undefined) {
      if (candidate + SIDING_HOLD_SECONDS <= start) {
        return candidate
      } else if (candidate < free) {
        candidate = free
      }
    }
  }
  return desiredStart === undefined ? free : candidate
}

export function advanceShortTurnFlag(input: {
  loop: boolean
  clock: number
  endAt: number
  shortTurns: boolean
  target: number | null
  peakActive: boolean
  nextShort: boolean
  arrivalIfShort: number | null
  sidingFreeAt: number
}): { peakActive: boolean; nextShort: boolean; target: number | null } {
  const peak = !input.loop && input.clock < input.endAt && input.shortTurns && input.target !== null
  let peakActive = input.peakActive
  let nextShort = input.nextShort
  if (peak !== peakActive) {
    peakActive = peak
    nextShort = false
  }
  if (!peak || input.target === null) return { peakActive, nextShort, target: null }
  if (!nextShort) return { peakActive, nextShort: true, target: null }
  const arrival = input.arrivalIfShort
  if (arrival === null || arrival + TURNBACK_CLEAR_SECONDS < input.sidingFreeAt) {
    return { peakActive, nextShort: true, target: null }
  }
  return { peakActive, nextShort: false, target: input.target }
}

function scheduledTurnbackDecision(s: GameState, depotId: DepotId, earliestDeparture?: number, forceNextShort = false) {
  const depot = s.depots[depotId]
  const target = defaultPeakTurnbackStation(s.line!, depotId)
  const earliest = earliestDeparture ?? s.clock + plannedRunSeconds(s, depotApproachDistance(s, depotId)) + TERMINUS_DWELL
  const departureAt = earliest
  const arrival = target === null ? null : predictStationArrival(s, depot.stationIdx, depotId, departureAt, target)
  const headwayMin = effectiveDepotHeadwayMin(s, depotId)
  const decision = advanceShortTurnFlag({
    loop: !!s.line!.loop,
    clock: s.clock,
    endAt: s.endAt,
    shortTurns: scheduledShortTurns(s, depotId, headwayMin, s.clock),
    target,
    peakActive: depot.peakShortTurnActive,
    nextShort: forceNextShort || depot.nextDepartureShortTurn,
    arrivalIfShort: arrival,
    sidingFreeAt: target === null || arrival === null ? -Infinity : turnbackSidingFreeAt(s, target, arrival + TURNBACK_CLEAR_SECONDS),
  })
  return { decision, departureAt }
}

export function selectScheduledTurnback(s: GameState, depotId: DepotId, earliestDeparture?: number): number | null {
  const depot = s.depots[depotId]
  const { decision, departureAt } = scheduledTurnbackDecision(s, depotId, earliestDeparture)
  depot.peakShortTurnActive = decision.peakActive
  depot.nextDepartureShortTurn = decision.nextShort
  if (decision.target !== null) {
    const { shortOriginToTb } = turnbackTimingOffset(s, depotId, decision.target)
    const retAt = departureAt + shortOriginToTb
    const slots = (depot.shortReturnSlots ?? []).filter((slot) => slot >= s.clock - 3600)
    slots.push(retAt)
    depot.shortReturnSlots = slots
  }
  return decision.target
}

// 预览和实际发车共用车底、配额与折返站占用判断，不改变运行状态。
export function previewDepotDispatch(s: GameState, depotId: DepotId, manual = false): DepotDispatchPlan | null {
  const depot = s.depots[depotId]
  const full = depot.plannedFullRemaining
  const short = depot.plannedShortRemaining
  const shortNew = depot.plannedShortNewRemaining ?? short ?? 0
  const shortActive = scheduledShortTurns(s, depotId, depotServiceHeadwayMin(s, depotId), s.clock)
  const shortPending = shortActive && (short ?? 0) > 0
  const remaining = (full ?? 0) > 0 || (shortPending && shortNew > 0)
  const ready = (vehicle: { readyAt?: number }) => (vehicle.readyAt ?? 0) <= s.time
  let vehicleIndex = (full ?? 0) > 0 ? depot.ready.findIndex((vehicle) => ready(vehicle) && !vehicle.plannedCycle) : -1
  if (vehicleIndex < 0) vehicleIndex = depot.ready.findIndex((vehicle) => ready(vehicle) && vehicle.plannedCycle)
  if (vehicleIndex < 0 && shortPending && shortNew > 0) vehicleIndex = depot.ready.findIndex((vehicle) => ready(vehicle) && !vehicle.plannedCycle)
  if (vehicleIndex < 0 && (manual || full === undefined || short === undefined)) vehicleIndex = depot.ready.findIndex(ready)
  if (vehicleIndex < 0) return null
  let existing = !!depot.ready[vehicleIndex].plannedCycle
  // 两端各自按全程、区间交替填充同一张运行图，不能因全程车未回库而连续投放区间车。
  if (!manual && !existing && full === 0 && shortPending && !depot.nextDepartureShortTurn) return null
  let planned = existing || remaining
  if (!shortActive || (shortTurnBounds(s.line!) && !shortPending) || (!existing && (!shortPending || (shortNew === 0 && !manual)))) {
    return { vehicleIndex, target: null, planned, useScheduledTurnback: false, forceNextShort: false }
  }
  const forceNextShort = !existing && full === 0
  const { decision } = scheduledTurnbackDecision(s, depotId, undefined, forceNextShort)
  if (forceNextShort && decision.target === null) return null
  // 首次投放优先使用预留的区间车底，不能把维持全程间隔的既有车底抽走。
  if (decision.target !== null && shortNew > 0) {
    const reserved = depot.ready.findIndex((vehicle) => ready(vehicle) && !vehicle.plannedCycle)
    if (reserved >= 0) {
      vehicleIndex = reserved
      existing = false
      planned = true
    }
  }
  return { vehicleIndex, target: decision.target, planned, useScheduledTurnback: true, forceNextShort }
}

export function previewNextDepotDispatch(s: GameState, depotId: DepotId): DepotDispatchPlan | null {
  const dispatchTime = Math.max(s.time, s.depots[depotId].nextDispatchAt)
  const depots: GameState['depots'] = [{ ...s.depots[0] }, { ...s.depots[1] }]
  const projected: GameState = { ...s, depots, time: dispatchTime, clock: s.clock + (dispatchTime - s.time) * TIME_SCALE }
  if (projected.clock >= projected.endAt) return null
  const depot = depots[depotId]
  const window = peakWindowAt(projected.cfg!.scenarioId, projected.clock)
  if (window && depot.shortTurnWindowStart !== window.start && defaultPeakTurnbackStation(projected.line!, depotId) !== null) {
    depot.shortTurnWindowStart = window.start
    depot.plannedShortRemaining = plannedFleetRequirements(projected).short[depotId]
    depot.peakShortTurnActive = true
    depot.nextDepartureShortTurn = true
    depot.shortReturnSlots = []
  }
  return previewDepotDispatch(projected, depotId)
}

export function assignServicePlan(
  s: GameState,
  train: TrainState,
  originIdx: number,
  departureAt: number,
  kind: TrainServicePlan['kind'],
  originDwell = stationDwellSeconds(s, originIdx),
) {
  const n = s.stations.length
  const arrivals: (number | null)[] = Array.from({ length: n }, () => null)
  const headways = Array.from({ length: n }, (_, i) => sectionHeadwayMin(s, i, train.dir, kind))
  arrivals[originIdx] = departureAt - originDwell
  let at = departureAt
  let previous = originIdx
  let loopArrivalAt: number | null = null
  for (let count = 0; count < n; count++) {
    const next = (previous + (train.dir === 0 ? 1 : -1) + n) % n
    at += plannedRunSeconds(s, sectionRunDistance(s, previous, next, train.dir))
    if (s.line!.loop && next === originIdx) { loopArrivalAt = at; break }
    arrivals[next] = at
    if ((!s.line!.loop || kind === 'short') && next === train.destinationIdx) break
    at += stationDwellSeconds(s, next)
    previous = next
  }
  train.servicePlan = {
    trip: (train.servicePlan?.trip ?? 0) + 1, kind, originIdx,
    destinationIdx: train.destinationIdx, dir: train.dir,
    departureAt, arrivals, headways, loopArrivalAt, started: false,
  }
}

// 始发尚未执行时重排本班，不改变班次编号与交路。
export function rebaseOriginServicePlan(s: GameState, train: TrainState, departureAt: number, originDwell: number) {
  const plan = train.servicePlan
  if (!plan || plan.started || train.stopIdx !== plan.originIdx) return
  if (train.scheduledShortTurn && train.turnbackAt !== null) {
    const slots = s.depots[train.originDepot].shortReturnSlots
    const offset = turnbackTimingOffset(s, train.originDepot, train.turnbackAt).shortOriginToTb
    const index = slots?.findIndex((slot) => Math.abs(slot - plan.departureAt - offset) < 0.01) ?? -1
    if (slots && index >= 0) {
      slots[index] = departureAt + offset
      slots.sort((a, b) => a - b)
    }
  }
  const { trip, kind, originIdx, headways } = plan
  assignServicePlan(s, train, originIdx, departureAt, kind, originDwell)
  train.servicePlan!.trip = trip
  train.servicePlan!.headways = headways
}

export function planDepotTrain(s: GameState, train: TrainState) {
  const origin = s.depots[train.originDepot].stationIdx
  const distance = Math.abs(train.pos - stationStopPosition(s, origin, train.dir))
  const at = s.clock + plannedRunSeconds(s, distance) + TERMINUS_DWELL
  assignServicePlan(s, train, origin, at, s.line!.loop ? 'loop' : train.scheduledShortTurn ? 'short' : 'full')
}

export function planTurnbackDeparture(s: GameState, train: TrainState, terminal: boolean) {
  train.delayMin = 0
  // 中间折返还要预留换端和出线时间。终点换端已在站台完成。
  let at = s.clock + RETURN_DEPARTURE_AFTER_ENTER_SECONDS
  if (terminal) {
    const depotId: DepotId = train.stopIdx === 0 ? 0 : 1
    const cycleTarget = train.shortTurnCycleTarget
    const shortTurnAt = cycleTarget != null && shortTurnCycleActive(s, depotId, s.clock)
      ? cycleTarget : train.plannedCycle ? null : selectScheduledTurnback(s, depotId, s.clock + 30)
    train.turnbackAt = shortTurnAt
    train.destinationIdx = shortTurnAt ?? (train.dir === 0 ? s.stations.length - 1 : 0)
    train.scheduledShortTurn = shortTurnAt !== null
    at = s.clock + 30
    if (cycleTarget != null && shortTurnAt === cycleTarget) {
      const travel = predictStationArrival(s, train.stopIdx, depotId, 0, cycleTarget)
      at = Math.max(at, turnbackSidingFreeAt(s, cycleTarget) - TURNBACK_CLEAR_SECONDS - travel)
      const depot = s.depots[depotId]
      depot.peakShortTurnActive = true
      depot.nextDepartureShortTurn = false
      depot.shortReturnSlots = (depot.shortReturnSlots ?? []).filter((slot) => slot >= s.clock - 3600)
      depot.shortReturnSlots.push(at + turnbackTimingOffset(s, depotId, cycleTarget).shortOriginToTb)
    }
  }
  assignServicePlan(s, train, train.stopIdx, at,
    s.line!.loop ? 'loop' : terminal ? train.scheduledShortTurn ? 'short' : 'full' : train.scheduledShortTurn ? 'short' : 'return', 30)
}

export function depotHasPendingOriginTrain(s: GameState, depotId: DepotId): boolean {
  const depot = s.depots[depotId]
  return s.trains.some((train) =>
    !train.toDepot && train.stopIdx === depot.stationIdx &&
    (train.turnbackPhase === 'terminal' ||
      (train.dir === depotId && train.state === 'dwell' && !train.servicePlan?.started)),
  )
}

export function plannedArrivalAt(train: TrainState, stationIdx: number): number | null {
  const plan = train.servicePlan
  if (!plan || plan.dir !== train.dir) return null
  if (plan.kind === 'loop' && plan.started && stationIdx === plan.originIdx) return plan.loopArrivalAt
  return plan.arrivals[stationIdx] ?? null
}

export function desiredServiceFleet(s: GameState): number {
  let oneWay = DEPOT_APPROACH / Math.max(1, s.line!.cruise)
  const count = s.line!.loop ? s.stations.length : s.stations.length - 1
  for (let i = 0; i < count; i++) {
    const next = (i + 1) % s.stations.length
    const distance = i === s.stations.length - 1 ? s.geo!.total - s.geo!.km[i] : s.geo!.km[next] - s.geo!.km[i]
    oneWay += plannedRunSeconds(s, distance) + stationDwellSeconds(s, next)
  }
  // 双向各自按周转时间配车；折返余量纳入计划，不通过无限加车追赶间隔。
  const cycle = s.line!.loop ? oneWay : oneWay * 2 + 220
  const h0 = effectiveDepotHeadwayMin(s, 0) * 60
  const h1 = effectiveDepotHeadwayMin(s, 1) * 60
  const fleet = s.line!.loop ? Math.ceil(cycle / h0) + Math.ceil(cycle / h1) : Math.ceil(cycle / Math.min(h0, h1))
  const legacy = Math.max(2, Math.min(s.fleet.max, fleet + 2))
  if (s.line!.loop) return legacy
  const service = shortTurnService(s)
  if (!service) return legacy
  // 区间车与全程各一半，按当下折返点以内的计划间隔核算运用车。
  const mixed = Math.ceil((fullRoundTripSeconds(s) + shortTurnCycleSeconds(s, service.dir, service.target)) / 2 / (service.innerMin * 60))
  return Math.max(2, Math.min(s.fleet.max, mixed + 2))
}

export function stationUpcomingTrains(s: GameState, stationIdx: number, dir: Dir) {
  return s.trains.flatMap((train) => {
    if (train.toDepot || train.state === 'out' || train.dir !== dir) return []
    if ((train.skip && train.nextStopIdx === stationIdx) ||
      (train.expressStops && !train.expressStops.includes(stationIdx) && stationIdx !== 0 && stationIdx !== s.stations.length - 1)) return []
    const at = plannedArrivalAt(train, stationIdx)
    if (at === null) return []
    const plan = train.servicePlan!
    // 已经服务过的车站不能继续作为下一班显示；存放线中的新交路尚未发车。
    if (plan.started && !s.line!.loop && (dir === 0 ? stationIdx <= train.stopIdx : stationIdx >= train.stopIdx)) return []
    if (plan.started && s.line!.loop && at < s.clock - 60) return []
    const delay = Math.max(0, train.delayMin * 60)
    const manualTurnback = train.state === 'turnback' && s.turnbacks.some((facility) =>
      facility.stationIdx === train.stopIdx && facility.controlMode === 'manual')
    const waiting = train.emergencyStop || train.hold !== 'none' || train.fault?.vmax === 0 || manualTurnback
    return [{ train, plannedAt: at, estimatedAt: waiting ? null : Math.max(s.clock, at + delay) }]
  }).sort((a, b) => (a.estimatedAt ?? Infinity) - (b.estimatedAt ?? Infinity)).slice(0, 3)
}
