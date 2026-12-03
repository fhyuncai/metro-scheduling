import { BASE_DWELL, DEPOT_APPROACH, INTERCHANGE_DWELL, MAX_SUBSTEP, TERMINUS_DWELL, TIME_SCALE, TRAIN_MOVE_SCALE, TURNBACK_CHANGE_SECONDS, TURNBACK_CLEAR_SECONDS, TURNBACK_ROUTE_SECONDS } from './constants'
import { stationStopPosition } from './geometry'
import { defaultPeakTurnbackStation } from './infrastructure'
import { effectiveDepotHeadwayMin } from './scenarios'
import { reachedStoppingPoint, speedTowardLimit, stationBrakeSpeed } from './trainMotion'
import type { DepotId, Dir, GameState, TrainServicePlan, TrainState } from './types'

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

export function sectionHeadwayMin(s: GameState, stationIdx: number, dir: Dir): number {
  const h = effectiveDepotHeadwayMin(s, dir)
  const service = s.line!.loop ? null : shortTurnService(s)
  if (!service) return h
  if (dir === service.dir) {
    const beyond = service.dir === 0 ? stationIdx > service.target : stationIdx < service.target
    return beyond ? service.outerMin : service.innerMin
  }
  const covered = service.dir === 0 ? stationIdx <= service.target : stationIdx >= service.target
  if (!covered) return service.reverseMin
  // 回程与对向全程在折返点以内交会。对向若按两倍间隔发车，这里回到小交路间隔。
  if (Math.abs(service.reverseMin - service.outerMin) < 1e-6) return service.innerMin
  return 1 / (1 / service.reverseMin + 1 / service.outerMin)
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
// 默认策略下，时刻表间隔达到这一档（平峰常见 7 分钟）时，在两班全程正中加开一班区间车。
const MIDPOINT_HEADWAY_MIN = 6
const roundTripCache = new Map<string, number>()
const shortCycleCache = new Map<string, number>()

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

// 运用车按全程周转维持不了该方向的目标间隔时，才从既定的一个方向开小交路。
export function fleetNeedsShortTurn(s: GameState, dir: Dir, headwayMin: number, clock: number): boolean {
  if (s.line!.loop || clock >= s.endAt || !(headwayMin > 0)) return false
  if (defaultPeakTurnbackStation(s.line!, dir) === null) return false
  return fullRoundTripSeconds(s) > (s.line!.fleet.service + SHORT_TURN_EXTRA_TRAINS) * headwayMin * 60
}

// 默认策略、时刻表间隔不少于 6 分钟时，全程仍按该间隔，两班之间加开一班区间车。
export function midpointShortTurn(s: GameState, dir: Dir, headwayMin: number, clock: number): boolean {
  if (s.line!.loop || clock >= s.endAt || headwayMin < MIDPOINT_HEADWAY_MIN) return false
  const strategy = s.depots[dir].dispatchStrategy ?? s.headwayStrategy
  if (strategy !== 'default') return false
  return defaultPeakTurnbackStation(s.line!, dir) !== null
}

export function scheduledShortTurns(s: GameState, dir: Dir, headwayMin: number, clock: number): boolean {
  return midpointShortTurn(s, dir, headwayMin, clock) || fleetNeedsShortTurn(s, dir, headwayMin, clock)
}

interface ShortTurnService {
  dir: Dir
  target: number
  innerMin: number
  outerMin: number
  reverseMin: number
}

// 小交路与全程一班隔一班，只从一个方向发。折返点以外只有全程车。
// 默认平峰：全程间隔不变，区间车插在正中，折返点以内约为一半。对向车库只接到全程车。
// 车不够跑全程时：折返点以内可以短于把同样的车全部跑全程，以外约为两倍。
export function shortTurnService(s: GameState): ShortTurnService | null {
  if (s.line!.loop) return null
  const dir: Dir = defaultPeakTurnbackStation(s.line!, 0) !== null ? 0 : 1
  const target = defaultPeakTurnbackStation(s.line!, dir)
  if (target === null) return null
  const headway = effectiveDepotHeadwayMin(s, dir)
  const other: Dir = dir === 0 ? 1 : 0
  if (midpointShortTurn(s, dir, headway, s.clock)) {
    const outerMin = headway
    return {
      dir,
      target,
      innerMin: headway / 2,
      outerMin,
      reverseMin: Math.max(effectiveDepotHeadwayMin(s, other), outerMin),
    }
  }
  if (!fleetNeedsShortTurn(s, dir, headway, s.clock)) return null
  const fleet = Math.max(1, s.line!.fleet.service)
  const innerBest = (fullRoundTripSeconds(s) + shortTurnCycleSeconds(s, dir, target)) / 2 / fleet / 60
  const innerMin = Math.max(headway, innerBest)
  const outerMin = innerMin * 2
  const reverseMin = Math.max(effectiveDepotHeadwayMin(s, other), outerMin)
  return { dir, target, innerMin, outerMin, reverseMin }
}

export function depotServiceHeadwayMin(s: GameState, depotId: DepotId): number {
  const service = s.line!.loop ? null : shortTurnService(s)
  if (!service) return effectiveDepotHeadwayMin(s, depotId)
  return depotId === service.dir ? service.innerMin : service.reverseMin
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

export function selectScheduledTurnback(s: GameState, depotId: DepotId, earliestDeparture?: number): number | null {
  const depot = s.depots[depotId]
  const target = defaultPeakTurnbackStation(s.line!, depotId)
  const earliest = earliestDeparture ?? s.clock + plannedRunSeconds(s, depotApproachDistance(s, depotId)) + TERMINUS_DWELL
  const departureAt = reserveOriginDeparture(s, depotId, earliest)
  const arrival = target === null ? null : predictStationArrival(s, depot.stationIdx, depotId, departureAt, target)
  const headwayMin = effectiveDepotHeadwayMin(s, depotId)
  const decision = advanceShortTurnFlag({
    loop: !!s.line!.loop,
    clock: s.clock,
    endAt: s.endAt,
    shortTurns: scheduledShortTurns(s, depotId, headwayMin, s.clock),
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
  const h = depotServiceHeadwayMin(s, depotId) * 60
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
  const legacy = Math.max(2, Math.min(s.fleet.max, fleet + 2))
  if (s.line!.loop) return legacy
  const shortDir: Dir = defaultPeakTurnbackStation(s.line!, 0) !== null ? 0 : 1
  const shortTarget = defaultPeakTurnbackStation(s.line!, shortDir)
  const shortHeadway = effectiveDepotHeadwayMin(s, shortDir)
  if (shortTarget === null || !scheduledShortTurns(s, shortDir, shortHeadway, s.clock)) return legacy
  // 区间车与全程各一半。默认平峰的目标是时刻表间隔的一半，车不够时目标就是该间隔。
  const innerSeconds = midpointShortTurn(s, shortDir, shortHeadway, s.clock) ? shortHeadway * 30 : shortHeadway * 60
  const mixed = Math.ceil((fullRoundTripSeconds(s) + shortTurnCycleSeconds(s, shortDir, shortTarget)) / 2 / innerSeconds)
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
    const waiting = train.hold !== 'none' || train.fault?.vmax === 0 || manualTurnback
    return [{ train, plannedAt: at, estimatedAt: waiting ? null : Math.max(s.clock, at + delay) }]
  }).sort((a, b) => (a.estimatedAt ?? Infinity) - (b.estimatedAt ?? Infinity)).slice(0, 3)
}
