import { ACCEL, BASE_DWELL, DECEL, DEPOT_APPROACH, INTERCHANGE_DWELL, MAX_SUBSTEP, TERMINUS_DWELL, TIME_SCALE, TRAIN_MOVE_SCALE, TURNBACK_CHANGE_SECONDS, TURNBACK_CLEAR_SECONDS, TURNBACK_ROUTE_SECONDS } from './constants'
import { stationStopPosition } from './geometry'
import { defaultPeakTurnbackStation } from './infrastructure'
import { effectiveDepotHeadwayMin } from './scenarios'
import type { DepotId, Dir, GameState, TrainServicePlan, TrainState } from './types'

// 所有计划时刻使用运营时钟秒；倍率只在估算现有物理模型时换算一次。
const runningTimeCache = new Map<string, number>()

export function plannedRunSeconds(s: GameState, distance: number): number {
  const key = `${s.line!.cruise}:${distance.toFixed(3)}`
  const cached = runningTimeCache.get(key)
  if (cached !== undefined) return cached
  // 按同一积分步长计算无阻塞运行时间，缓存静态结果；不另设一套近似旅行速度。
  let remaining = Math.max(0, distance)
  let speed = 0
  let elapsed = 0
  while (remaining > 0.6 && elapsed < 7200) {
    const limit = Math.min(s.line!.cruise, Math.sqrt(2 * DECEL / TRAIN_MOVE_SCALE * remaining))
    speed = speed < limit ? Math.min(limit, speed + ACCEL * MAX_SUBSTEP)
      : Math.max(limit, speed - DECEL * MAX_SUBSTEP)
    remaining -= speed * MAX_SUBSTEP * TRAIN_MOVE_SCALE
    elapsed += MAX_SUBSTEP
  }
  const result = elapsed * TIME_SCALE
  runningTimeCache.set(key, result)
  return result
}

export function stationDwellSeconds(s: GameState, stationIdx: number): number {
  if (!s.line!.loop && (stationIdx === 0 || stationIdx === s.stations.length - 1)) return TERMINUS_DWELL
  return s.line!.stations[stationIdx].tr.length ? INTERCHANGE_DWELL : BASE_DWELL
}

export function sectionHeadwayMin(s: GameState, stationIdx: number, dir: Dir): number {
  const h = effectiveDepotHeadwayMin(s, dir)
  if (s.line!.loop) return h
  const target = h <= 4 ? defaultPeakTurnbackStation(s.line!, dir) : null
  const beyondShortTurn = target !== null && (dir === 0 ? stationIdx > target : stationIdx < target)
  let frequency = 1 / (h * (beyondShortTurn ? 2 : 1))
  const reverseDir: Dir = dir === 0 ? 1 : 0
  const reverseHeadway = effectiveDepotHeadwayMin(s, reverseDir)
  const reverseTarget = reverseHeadway <= 4 ? defaultPeakTurnbackStation(s.line!, reverseDir) : null
  // 对向始发的小交路换端后成为本方向接续车，也纳入该区段的服务频率。
  if (reverseTarget !== null && (dir === 0 ? stationIdx >= reverseTarget : stationIdx <= reverseTarget)) {
    frequency += 1 / (reverseHeadway * 2)
  }
  return 1 / frequency
}

// 存放线从清客结束、进路办理起占用，到出线进路走完释放。
// 清客 30 + 进线 20 + 换端 60 + 出线 20 = 130 游戏秒（相对到达）。
export const SIDING_HOLD_SECONDS = TURNBACK_ROUTE_SECONDS + TURNBACK_CHANGE_SECONDS + TURNBACK_ROUTE_SECONDS
export const SIDING_RELEASE_AFTER_ARRIVAL = TURNBACK_CLEAR_SECONDS + SIDING_HOLD_SECONDS
// 驶入存放线后，planTurnbackDeparture 把站台发车定在 110 游戏秒后（换端、出线、再停站）。
export const RETURN_DEPARTURE_AFTER_ENTER_SECONDS = 110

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

// 与 plannedRunSeconds 同一套积分。elapsed 为游戏秒，返回已走行程和此刻速度。
export function integrateRunProgress(
  cruise: number,
  distance: number,
  elapsedGameSeconds: number,
): { covered: number; speed: number } {
  let remaining = Math.max(0, distance)
  let speed = 0
  let elapsed = 0
  const limitTime = Math.max(0, elapsedGameSeconds) / TIME_SCALE
  while (remaining > 0.6 && elapsed + 1e-9 < limitTime && elapsed < 7200) {
    const limit = Math.min(cruise, Math.sqrt((2 * DECEL) / TRAIN_MOVE_SCALE * remaining))
    speed = speed < limit ? Math.min(limit, speed + ACCEL * MAX_SUBSTEP) : Math.max(limit, speed - DECEL * MAX_SUBSTEP)
    const step = Math.min(MAX_SUBSTEP, limitTime - elapsed)
    remaining -= speed * step * TRAIN_MOVE_SCALE
    elapsed += step
  }
  if (remaining <= 0.6) return { covered: distance, speed: 0 }
  return { covered: Math.max(0, distance - remaining), speed }
}

function readyGameClock(s: GameState, realReady: number): number {
  return s.clock + (realReady - s.time) * TIME_SCALE
}

// 存放线下次可以办理进线的游戏时钟。已经过去则小于当前时刻。
export function turnbackSidingFreeAt(s: GameState, stationIdx: number): number {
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
  let free = -Infinity
  spans.sort((a, b) => a.needAt - b.needAt)
  for (const span of spans) {
    const start = Math.max(span.needAt, free)
    free = start + span.hold
  }
  return free
}

export function advanceShortTurnFlag(input: {
  loop: boolean
  clock: number
  endAt: number
  headwayMin: number
  target: number | null
  peakActive: boolean
  nextShort: boolean
  arrivalIfShort: number | null
  sidingFreeAt: number
}): { peakActive: boolean; nextShort: boolean; target: number | null } {
  const peak = !input.loop && input.clock < input.endAt && input.target !== null && input.headwayMin <= 4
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

export function selectScheduledTurnback(s: GameState, depotId: DepotId, earliestDeparture?: number): number | null {
  const depot = s.depots[depotId]
  const target = defaultPeakTurnbackStation(s.line!, depotId)
  const earliest = earliestDeparture ?? s.clock + plannedRunSeconds(s, depotApproachDistance(s, depotId)) + TERMINUS_DWELL
  const departureAt = reserveOriginDeparture(s, depotId, earliest)
  const arrival = target === null ? null : predictStationArrival(s, depot.stationIdx, depotId, departureAt, target)
  const decision = advanceShortTurnFlag({
    loop: !!s.line!.loop,
    clock: s.clock,
    endAt: s.endAt,
    headwayMin: effectiveDepotHeadwayMin(s, depotId),
    target,
    peakActive: depot.peakShortTurnActive,
    nextShort: depot.nextDepartureShortTurn,
    arrivalIfShort: arrival,
    sidingFreeAt: target === null ? -Infinity : turnbackSidingFreeAt(s, target),
  })
  depot.peakShortTurnActive = decision.peakActive
  depot.nextDepartureShortTurn = decision.nextShort
  return decision.target
}

export function reserveOriginDeparture(s: GameState, depotId: DepotId, earliest: number): number {
  const depot = s.depots[depotId]
  const h = effectiveDepotHeadwayMin(s, depotId) * 60
  const pending = s.trains.flatMap((train) => train.state !== 'out' && !train.toDepot && train.servicePlan?.originIdx === depot.stationIdx &&
    train.servicePlan.dir === depotId ? [train.servicePlan.departureAt] : [])
  const last = Math.max(...pending,
    depot.lastServiceDepartureAt === undefined ? -Infinity : s.clock + (depot.lastServiceDepartureAt - s.time) * TIME_SCALE)
  const at = Math.max(earliest, last + h)
  return at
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
  const headways = Array.from({ length: n }, (_, i) => sectionHeadwayMin(s, i, train.dir))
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

export function planDepotTrain(s: GameState, train: TrainState) {
  const origin = s.depots[train.originDepot].stationIdx
  const distance = Math.abs(train.pos - stationStopPosition(s, origin, train.dir))
  const at = reserveOriginDeparture(s, train.originDepot,
    s.clock + plannedRunSeconds(s, distance) + TERMINUS_DWELL)
  assignServicePlan(s, train, origin, at, s.line!.loop ? 'loop' : train.scheduledShortTurn ? 'short' : 'full')
}

export function planTurnbackDeparture(s: GameState, train: TrainState, terminal: boolean) {
  train.delayMin = 0
  // 中间折返还要预留换端和出线时间。终点换端已在站台完成。
  let at = s.clock + RETURN_DEPARTURE_AFTER_ENTER_SECONDS
  if (terminal) {
    const depotId: DepotId = train.stopIdx === 0 ? 0 : 1
    const shortTurnAt = selectScheduledTurnback(s, depotId, s.clock + 30)
    train.turnbackAt = shortTurnAt
    train.destinationIdx = shortTurnAt ?? (train.dir === 0 ? s.stations.length - 1 : 0)
    train.scheduledShortTurn = shortTurnAt !== null
    at = reserveOriginDeparture(s, depotId, s.clock + 30)
  }
  assignServicePlan(s, train, train.stopIdx, at,
    s.line!.loop ? 'loop' : terminal ? train.scheduledShortTurn ? 'short' : 'full' : 'return', 30)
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
  return Math.max(2, Math.min(s.fleet.max, fleet + 2))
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
    const waiting = train.hold !== 'none' || train.fault?.vmax === 0 || manualTurnback
    return [{ train, plannedAt: at, estimatedAt: waiting ? null : Math.max(s.clock, at + delay) }]
  }).sort((a, b) => (a.estimatedAt ?? Infinity) - (b.estimatedAt ?? Infinity)).slice(0, 3)
}
