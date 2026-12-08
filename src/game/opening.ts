import {
  BASE_DWELL,
  BLOCK_LEN,
  DEPOT_APPROACH,
  OFFPEAK_HEADWAY,
  SHIFT_START,
  TERMINUS_DWELL,
  TIME_SCALE,
  TRAIN_LEN,
  TURNBACK_CHANGE_SECONDS,
  TURNBACK_CLEAR_SECONDS,
  TURNBACK_ROUTE_SECONDS,
} from './constants'
import { entrySignalStopDistance, stationStopPosition } from './geometry'
import { defaultPeakTurnbackStation, shortTurnBounds } from './infrastructure'
import { headwayMin, peakWindowAt } from './scenarios'
import {
  RETURN_DEPARTURE_AFTER_ENTER_SECONDS,
  SIDING_HOLD_SECONDS,
  alignShortTurnDispatchClock,
  advanceShortTurnFlag,
  assignServicePlan,
  computeNextDepotDispatchClock,
  depotApproachDistance,
  depotServiceHeadwayMinAt,
  integrateRunProgress,
  plannedRunSeconds,
  plannedFleetRequirements,
  predictStationArrival,
  scheduledShortTurns,
  shortTurnContinuation,
  sectionRunDistance,
  shortTurnDirAndTarget,
  stationDwellSeconds,
  turnbackTimingOffset,
} from './servicePlan'
import type { DepotId, Dir, GameState, TrainServicePlan, TrainState } from './types'

// 回库后的计划整备。实车回库仍用随机整备，开局运行图取常见的 3 个运营分钟。
const DEPOT_TURNAROUND_GAME_SECONDS = 3 * 60
const PLATFORM_DWELL_SECONDS = BASE_DWELL

interface TripPlan {
  originIdx: number
  departureAt: number
  kind: TrainServicePlan['kind']
  started: boolean
  trip: number
  originDwell: number
}

type DutyState =
  | { type: 'approach'; t0: number; t1: number; originDepartAt: number }
  | { type: 'dwell'; t0: number; t1: number; idx: number; physical: number }
  | { type: 'run'; t0: number; t1: number; fromIdx: number; toIdx: number }
  | { type: 'entry-hold'; t0: number; t1: number; idx: number }
  | { type: 'tb-platform'; t0: number; t1: number; idx: number }
  | { type: 'tb-entering'; t0: number; t1: number; idx: number }
  | { type: 'tb-stored'; t0: number; t1: number; idx: number; platformDepart: number }
  | { type: 'tb-exiting'; t0: number; t1: number; idx: number; platformDepart: number }
  | { type: 'inbound-dwell'; t0: number; t1: number; idx: number; depotId: DepotId }
  | { type: 'inbound-run'; t0: number; t1: number; depotId: DepotId; fromPos: number; toPos: number }

interface Duty {
  id: number
  num: number
  originDepot: DepotId
  launchIndex: number
  dir: Dir
  destinationIdx: number
  turnbackAt: number | null
  scheduledShortTurn: boolean
  shortTurnCycleTarget?: number | null
  plannedCycle?: boolean
  plan: TripPlan
  state: DutyState
  token: number
  stowed: boolean
  pendingLap: boolean
}

interface DepotSim {
  lastDispatch: number
  nextDispatch: number
  lastOrigin: number
  lastService: number
  peakActive: boolean
  nextShort: boolean
  lastShort: boolean
  token: number
  waitingVehicle: boolean
  fullRemaining: number
  shortRemaining: number
  shortNewRemaining: number
  windowStart: number | null
  shortReturnSlots?: number[]
}

interface PoolVehicle {
  num: number
  readyAt?: number
  plannedCycle?: boolean
}

interface SimEvent {
  at: number
  kind: number
  token: number
  depotId: DepotId
  dutyId: number
}

// 各班次共用 5:20 运行图：按当时时刻表间隔把双向列车均匀停在各站，统一 5:25 发车。
// 更晚的开局把这张图快进到值乘开始时刻，并保留计划中尚未出库的车底数。
export function seedOpeningService(s: GameState) {
  const now = s.clock
  const scenario = s.cfg!.scenarioId
  const n = s.stations.length
  const loop = !!s.line!.loop
  const pools: PoolVehicle[][] = s.depots.map((depot) => depot.ready.map((vehicle) => ({ num: vehicle.num, plannedCycle: vehicle.plannedCycle })))
  s.depots.forEach((depot) => { depot.ready = [] })
  const sims: DepotSim[] = [0, 1].map(() => ({
    lastDispatch: SHIFT_START,
    nextDispatch: SHIFT_START,
    lastOrigin: -Infinity,
    lastService: -Infinity,
    peakActive: false,
    nextShort: false,
    lastShort: false,
    token: 0,
    waitingVehicle: false,
    fullRemaining: 0,
    shortRemaining: 0,
    shortNewRemaining: 0,
    windowStart: null,
  }))
  const fleetPlan = plannedFleetRequirements(s)
  sims.forEach((sim, depotId) => {
    sim.shortRemaining = fleetPlan.short[depotId]
    sim.shortNewRemaining = fleetPlan.short[depotId]
  })
  const sidingReservations = new Map<number, { start: number; end: number }[]>()
  const duties: Duty[] = []
  let dutySerial = 0
  let launchSerial = 0
  const heap: SimEvent[] = []

  const gameToReal = (game: number) => s.time - (s.clock - game) / TIME_SCALE
  const nextIndex = (dir: Dir, idx: number) => (idx + (dir === 0 ? 1 : -1) + n) % n
  const depotStation = (depotId: DepotId) => s.depots[depotId].stationIdx
  const pocket = (depotId: DepotId) => depotId === 0
    ? -DEPOT_APPROACH
    : loop
      ? s.geo!.km[depotStation(1)] + DEPOT_APPROACH
      : s.geo!.total + DEPOT_APPROACH

  const pushEvent = (event: SimEvent) => {
    heap.push(event)
    let i = heap.length - 1
    while (i > 0) {
      const parent = (i - 1) >> 1
      if (!earlier(heap[i], heap[parent])) break
      ;[heap[i], heap[parent]] = [heap[parent], heap[i]]
      i = parent
    }
  }
  const popEvent = (): SimEvent | undefined => {
    if (!heap.length) return
    const top = heap[0]
    const last = heap.pop()!
    if (heap.length) {
      heap[0] = last
      let i = 0
      for (;;) {
        const left = i * 2 + 1
        const right = left + 1
        let smallest = i
        if (left < heap.length && earlier(heap[left], heap[smallest])) smallest = left
        if (right < heap.length && earlier(heap[right], heap[smallest])) smallest = right
        if (smallest === i) break
        ;[heap[i], heap[smallest]] = [heap[smallest], heap[i]]
        i = smallest
      }
    }
    return top
  }

  const scheduleDepot = (depotId: DepotId, at: number) => {
    const sim = sims[depotId]
    sim.token++
    sim.nextDispatch = at
    if (at <= now + 1e-4) {
      pushEvent({ at, kind: 1, token: sim.token, depotId, dutyId: -1 })
    }
  }
  const arm = (duty: Duty, state: DutyState) => {
    duty.state = state
    duty.token++
    if (state.t1 <= now + 1e-4) {
      pushEvent({ at: state.t1, kind: 0, token: duty.token, depotId: 0, dutyId: duty.id })
    }
  }
  const shortPair = shortTurnDirAndTarget(s)
  const gapMin = (depotId: DepotId, at: number) => {
    const gap = depotServiceHeadwayMinAt(s, depotId, at)
    const window = peakWindowAt(scenario, at)
    return shortPair && shortTurnBounds(s.line!) && window &&
      sims[depotId].windowStart === window.start && sims[depotId].shortRemaining === 0
      ? gap * 2 : gap
  }
  const nextLeave = (last: number, depotId: DepotId) => {
    const window = peakWindowAt(scenario, last)
    const sim = sims[depotId]
    const nominal = shortPair && shortTurnBounds(s.line!) && window &&
      sims[depotId].windowStart === window.start && sims[depotId].shortRemaining === 0
      ? last + gapMin(depotId, last) * 60
      : computeNextDepotDispatchClock(s, depotId, last, shortPair ? sims[shortPair.dir].shortReturnSlots : undefined)
    return alignShortTurnDispatchClock(s, depotId, last, nominal, sim.lastShort, sim.shortRemaining > 0)
  }
  const bookShortTurn = (depotId: DepotId, at: number, earliest: number) => {
    const sim = sims[depotId]
    const headway = headwayMin(scenario, at)
    const minGap = shortPair && depotId === shortPair.other ? gapMin(depotId, at) * 60 * 0.8 : gapMin(depotId, at) * 60
    const originDepart = Math.max(earliest, sim.lastOrigin + minGap)
    const target = defaultPeakTurnbackStation(s.line!, depotId)
    const arrival = target === null
      ? null
      : predictStationArrival(s, depotStation(depotId), depotId, originDepart, target)
    let sidingFreeAt = arrival === null ? -Infinity : arrival + TURNBACK_CLEAR_SECONDS
    for (const reserved of [...(target === null ? [] : sidingReservations.get(target) ?? [])].sort((a, b) => a.start - b.start)) {
      if (sidingFreeAt + SIDING_HOLD_SECONDS <= reserved.start) break
      if (sidingFreeAt < reserved.end) sidingFreeAt = reserved.end
    }
    const decision = advanceShortTurnFlag({
      loop,
      clock: at,
      endAt: s.endAt,
      shortTurns: scheduledShortTurns(s, depotId, headway, at),
      target,
      peakActive: sim.peakActive,
      nextShort: sim.nextShort,
      arrivalIfShort: arrival,
      sidingFreeAt,
    })
    sim.peakActive = decision.peakActive
    sim.nextShort = decision.nextShort
    sim.lastOrigin = originDepart
    if (decision.target !== null && arrival !== null) {
      const start = arrival + TURNBACK_CLEAR_SECONDS
      const reservations = sidingReservations.get(decision.target) ?? []
      reservations.push({ start, end: start + SIDING_HOLD_SECONDS })
      sidingReservations.set(decision.target, reservations)
      const retAt = originDepart + turnbackTimingOffset(s, depotId, decision.target).shortOriginToTb
      sim.shortReturnSlots = (sim.shortReturnSlots ?? []).filter((slot) => slot >= at - 3600)
      sim.shortReturnSlots.push(retAt)
    }
    return { originDepart, target: decision.target }
  }
  const blocksDepot = (duty: Duty, depotId: DepotId) => {
    if (duty.stowed) return false
    const station = depotStation(depotId)
    const state = duty.state
    if (state.type === 'approach' && duty.originDepot === depotId) return true
    if (state.type === 'inbound-dwell' && state.idx === station && duty.dir === depotId) return true
    if (state.type === 'entry-hold' && state.idx === station && duty.dir === depotId) return true
    if (state.type === 'dwell' && state.idx === station && duty.dir === depotId &&
      (!duty.plan.started || duty.pendingLap)) return true
    return false
  }
  // 同一到站方向的站台只能停一列车。后车停在进站信号前，直到前车离开站台。
  const arrivalRelease = (duty: Duty, idx: number, at: number) => {
    const selfT0 = duty.state.type === 'entry-hold' ? duty.state.t0 : Number.POSITIVE_INFINITY
    let until = Number.POSITIVE_INFINITY
    let blocked = false
    for (const other of duties) {
      if (other === duty || other.stowed || other.dir !== duty.dir) continue
      const state = other.state
      const onPlatform = (state.type === 'inbound-dwell' || state.type === 'dwell') &&
        state.idx === idx
      const ahead = state.type === 'entry-hold' && state.idx === idx &&
        (state.t0 < selfT0 || (state.t0 === selfT0 && other.id < duty.id))
      if (!onPlatform && !ahead) continue
      blocked = true
      until = Math.min(until, state.t1)
    }
    if (!blocked) return null
    return Math.max(until, at + 1e-3)
  }
  const holdForPlatform = (duty: Duty, idx: number, at: number) => {
    const until = arrivalRelease(duty, idx, at)
    if (until === null) return false
    const t0 = duty.state.type === 'entry-hold' ? duty.state.t0 : at
    arm(duty, { type: 'entry-hold', t0, t1: until, idx })
    return true
  }
  const startRun = (duty: Duty, at: number, fromIdx: number) => {
    const toIdx = nextIndex(duty.dir, fromIdx)
    const distance = sectionRunDistance(s, fromIdx, toIdx, duty.dir)
    arm(duty, { type: 'run', t0: at, t1: at + plannedRunSeconds(s, distance), fromIdx, toIdx })
  }
  const arriveStation = (duty: Duty, idx: number, at: number) => {
    if (duty.scheduledShortTurn && idx === duty.destinationIdx) {
      arm(duty, { type: 'tb-platform', t0: at, t1: at + TURNBACK_CLEAR_SECONDS, idx })
      return
    }
    const terminal = !loop && (idx === 0 || idx === n - 1)
    if (terminal && idx === duty.destinationIdx) {
      if (holdForPlatform(duty, idx, at)) return
      const depotId: DepotId = idx === 0 ? 0 : 1
      duty.shortTurnCycleTarget = null
      arm(duty, { type: 'inbound-dwell', t0: at, t1: at + TERMINUS_DWELL, idx, depotId })
      return
    }
    if (loop && idx === duty.plan.originIdx && duty.plan.started) {
      if (holdForPlatform(duty, idx, at)) return
      const physical = stationDwellSeconds(s, idx)
      const ready = at + physical
      // 环线没有终点站。回到车库所在站时按当前间隔接续。
      const slot = Math.max(ready, nextLeave(sims[duty.dir].lastDispatch, duty.dir))
      if (at >= s.endAt) {
        arm(duty, { type: 'inbound-dwell', t0: at, t1: at + TERMINUS_DWELL, idx, depotId: duty.dir })
        return
      }
      duty.pendingLap = true
      arm(duty, { type: 'dwell', t0: at, t1: slot, idx, physical })
      return
    }
    if (holdForPlatform(duty, idx, at)) return
    const physical = stationDwellSeconds(s, idx)
    arm(duty, { type: 'dwell', t0: at, t1: at + physical, idx, physical })
  }
  const departStation = (duty: Duty, at: number, idx: number) => {
    if (duty.pendingLap) {
      duty.pendingLap = false
      duty.plan = {
        originIdx: idx,
        departureAt: at,
        kind: 'loop',
        started: false,
        trip: duty.plan.trip + 1,
        originDwell: stationDwellSeconds(s, idx),
      }
      duty.destinationIdx = duty.dir === 0 ? n - 1 : 0
      duty.scheduledShortTurn = false
      duty.turnbackAt = null
    }
    const starting = !duty.plan.started && idx === duty.plan.originIdx
    if (starting) {
      if (idx === depotStation(duty.dir)) {
        sims[duty.dir].lastService = Math.max(sims[duty.dir].lastService, at)
        if (duty.plan.trip > 1) {
          sims[duty.dir].lastDispatch = at
          scheduleDepot(duty.dir, nextLeave(at, duty.dir))
        }
      }
      duty.plan.started = true
    }
    startRun(duty, at, idx)
  }
  const launch = (depotId: DepotId, at: number) => {
    const sim = sims[depotId]
    const window = peakWindowAt(scenario, at)
    if (window && sim.windowStart !== window.start && defaultPeakTurnbackStation(s.line!, depotId) !== null) {
      sim.windowStart = window.start
      sim.shortRemaining = fleetPlan.short[depotId]
      sim.peakActive = true
      sim.nextShort = true
      sim.shortReturnSlots = []
    }
    const shortActive = scheduledShortTurns(s, depotId, headwayMin(scenario, at), at)
    const shortPending = shortActive && sim.shortRemaining > 0
    const remaining = sim.fullRemaining > 0 || (shortPending && sim.shortNewRemaining > 0)
    let vehicleIdx = sim.fullRemaining > 0 ? pools[depotId].findIndex((vehicle) => !vehicle.plannedCycle && (vehicle.readyAt ?? -Infinity) <= at) : -1
    if (vehicleIdx < 0) vehicleIdx = pools[depotId].findIndex((vehicle) => vehicle.plannedCycle && (vehicle.readyAt ?? -Infinity) <= at)
    if (vehicleIdx < 0 && shortPending && sim.shortNewRemaining > 0) vehicleIdx = pools[depotId].findIndex((vehicle) => !vehicle.plannedCycle && (vehicle.readyAt ?? -Infinity) <= at)
    if (vehicleIdx < 0) {
      sims[depotId].waitingVehicle = true
      const nextReady = pools[depotId].reduce((soonest, vehicle) =>
        remaining || vehicle.plannedCycle ? Math.min(soonest, vehicle.readyAt ?? Infinity) : soonest, Infinity)
      if (nextReady < Infinity) scheduleDepot(depotId, Math.max(at + 1e-3, nextReady))
      return
    }
    let existing = !!pools[depotId][vehicleIdx].plannedCycle
    if (!existing && sim.fullRemaining === 0 && shortPending && !sim.nextShort) {
      sim.waitingVehicle = true
      return
    }
    const approach = plannedRunSeconds(s, depotApproachDistance(s, depotId))
    let booked: { originDepart: number; target: number | null }
    if (!shortActive || (shortTurnBounds(s.line!) && !shortPending) || (!existing && (!shortPending || sim.shortNewRemaining === 0))) {
      const originDepart = Math.max(at + approach + TERMINUS_DWELL, sim.lastOrigin + gapMin(depotId, at) * 60)
      sim.lastOrigin = originDepart
      sim.nextShort = true
      booked = { originDepart, target: null }
    } else {
      if (!existing && sim.fullRemaining === 0) sim.nextShort = true
      booked = bookShortTurn(depotId, at, at + approach + TERMINUS_DWELL)
      if (!existing && booked.target === null && sim.fullRemaining === 0) {
        scheduleDepot(depotId, nextLeave(at, depotId))
        return
      }
    }
    if (booked.target !== null && sim.shortNewRemaining > 0) {
      const reserved = pools[depotId].findIndex((vehicle) => !vehicle.plannedCycle && (vehicle.readyAt ?? -Infinity) <= at)
      if (reserved >= 0) {
        vehicleIdx = reserved
        existing = false
      }
    }
    const [vehicle] = pools[depotId].splice(vehicleIdx, 1)
    sim.waitingVehicle = false
    if (!existing && booked.target === null && sim.fullRemaining > 0) sim.fullRemaining--
    if (booked.target !== null && sim.shortRemaining > 0) sim.shortRemaining--
    if (!existing && booked.target !== null && sim.shortNewRemaining > 0) sim.shortNewRemaining--
    const origin = depotStation(depotId)
    const duty: Duty = {
      id: dutySerial++,
      num: vehicle.num,
      originDepot: depotId,
      launchIndex: launchSerial++,
      dir: depotId,
      destinationIdx: booked.target ?? (depotId === 0 ? n - 1 : 0),
      turnbackAt: booked.target,
      scheduledShortTurn: booked.target !== null,
      plannedCycle: true,
      plan: {
        originIdx: origin,
        departureAt: booked.originDepart,
        kind: loop ? 'loop' : booked.target ? 'short' : 'full',
        started: false,
        trip: 1,
        originDwell: stationDwellSeconds(s, origin),
      },
      state: { type: 'approach', t0: at, t1: at + approach, originDepartAt: booked.originDepart },
      token: 0,
      stowed: false,
      pendingLap: false,
    }
    duties.push(duty)
    arm(duty, duty.state)
    sims[depotId].lastDispatch = at
    sims[depotId].lastShort = booked.target !== null
    scheduleDepot(depotId, nextLeave(at, depotId))
  }
  const onDuty = (duty: Duty, at: number) => {
    const state = duty.state
    if (state.type === 'approach') {
      const until = arrivalRelease(duty, duty.plan.originIdx, at)
      if (until !== null) {
        const resume = Math.max(until, at + 1e-3)
        if (resume > at + 1e-6) {
          arm(duty, { type: 'approach', t0: state.t0, t1: resume, originDepartAt: state.originDepartAt })
          return
        }
      }
      const physical = stationDwellSeconds(s, duty.plan.originIdx)
      const leaveAt = Math.max(state.originDepartAt, at + physical)
      arm(duty, { type: 'dwell', t0: at, t1: leaveAt, idx: duty.plan.originIdx, physical })
      return
    }
    if (state.type === 'dwell') {
      if (duty.shortTurnCycleTarget != null && duty.scheduledShortTurn &&
        !shortTurnContinuation(s, state.idx, at, duty.originDepot) && !duty.plan.started) {
        duty.shortTurnCycleTarget = null
        duty.scheduledShortTurn = false
        duty.turnbackAt = null
        duty.destinationIdx = duty.dir === 0 ? n - 1 : 0
        duty.plan.kind = 'return'
      }
      departStation(duty, at, state.idx)
      return
    }
    if (state.type === 'run') {
      arriveStation(duty, state.toIdx, at)
      return
    }
    if (state.type === 'entry-hold') {
      arriveStation(duty, state.idx, at)
      return
    }
    if (state.type === 'tb-platform') {
      arm(duty, { type: 'tb-entering', t0: at, t1: at + TURNBACK_ROUTE_SECONDS, idx: state.idx })
      return
    }
    if (state.type === 'tb-entering') {
      const platformDepart = at + RETURN_DEPARTURE_AFTER_ENTER_SECONDS
      const nextTarget = duty.scheduledShortTurn || duty.shortTurnCycleTarget != null
        ? shortTurnContinuation(s, state.idx, at, duty.originDepot) : null
      duty.shortTurnCycleTarget = nextTarget === null ? null : duty.shortTurnCycleTarget ?? state.idx
      duty.dir = duty.dir === 0 ? 1 : 0
      duty.scheduledShortTurn = nextTarget !== null
      duty.turnbackAt = state.idx
      duty.destinationIdx = nextTarget ?? (duty.dir === 0 ? n - 1 : 0)
      duty.plan = {
        originIdx: state.idx,
        departureAt: platformDepart,
        kind: nextTarget === null ? 'return' : 'short',
        started: false,
        trip: duty.plan.trip + 1,
        originDwell: PLATFORM_DWELL_SECONDS,
      }
      arm(duty, {
        type: 'tb-stored', t0: at, t1: at + TURNBACK_CHANGE_SECONDS, idx: state.idx, platformDepart,
      })
      return
    }
    if (state.type === 'tb-stored') {
      arm(duty, {
        type: 'tb-exiting', t0: at, t1: at + TURNBACK_ROUTE_SECONDS, idx: state.idx, platformDepart: state.platformDepart,
      })
      return
    }
    if (state.type === 'tb-exiting') {
      if (duty.shortTurnCycleTarget != null && !shortTurnContinuation(s, state.idx, at, duty.originDepot)) {
        duty.shortTurnCycleTarget = null
        duty.scheduledShortTurn = false
        duty.destinationIdx = duty.dir === 0 ? n - 1 : 0
        duty.plan.kind = 'return'
      }
      duty.turnbackAt = duty.scheduledShortTurn ? duty.destinationIdx : null
      const physical = PLATFORM_DWELL_SECONDS
      arm(duty, {
        type: 'dwell', t0: at, t1: Math.max(state.platformDepart, at + physical), idx: state.idx, physical,
      })
      return
    }
    if (state.type === 'inbound-dwell') {
      const fromPos = stationStopPosition(s, state.idx, duty.dir)
      const toPos = pocket(state.depotId)
      const distance = Math.abs(toPos - fromPos)
      arm(duty, {
        type: 'inbound-run', t0: at, t1: at + plannedRunSeconds(s, distance), depotId: state.depotId, fromPos, toPos,
      })
      return
    }
    duty.stowed = true
    const depotId = state.type === 'inbound-run' ? state.depotId : duty.originDepot
    pools[depotId].push({ num: duty.num, readyAt: at + DEPOT_TURNAROUND_GAME_SECONDS, plannedCycle: duty.plannedCycle })
    if (sims[depotId].waitingVehicle) {
      sims[depotId].waitingVehicle = false
      scheduleDepot(depotId, at + DEPOT_TURNAROUND_GAME_SECONDS)
    }
  }

  // 5:20 的布车仍按时刻表间隔均匀停站，全部全程，统一 5:25 发车。
  // 默认策略且间隔不少于 6 分钟时，发小交路的那端下一班在正中加开区间车。
  const openingDepart = 5 * 3600 + 25 * 60
  const headwaySec = OFFPEAK_HEADWAY * 60
  {
    const remainderToStart = (from: number, dir: Dir) => {
      const start = depotStation(dir)
      let back = 0
      let cursor = from
      for (let guard = 0; guard < n && cursor !== start; guard++) {
        const next = nextIndex(dir, cursor)
        back += plannedRunSeconds(s, sectionRunDistance(s, cursor, next, dir))
        if (next !== start) back += stationDwellSeconds(s, next)
        cursor = next
        if (back >= headwaySec) return back
      }
      return back
    }
    const originsFor = (dir: Dir) => {
      const start = loop ? depotStation(dir) : dir === 0 ? 0 : n - 1
      const far = dir === 0 ? n - 1 : 0
      const origins = [start]
      let idx = start
      let since = 0
      for (let step = 0; step < n - 1; step++) {
        const next = nextIndex(dir, idx)
        if (!loop && next === far) break
        if (loop && next === start) break
        since += plannedRunSeconds(s, sectionRunDistance(s, idx, next, dir)) + stationDwellSeconds(s, next)
        if (since + 1e-6 >= headwaySec) {
          if (loop && remainderToStart(next, dir) + 1e-6 < headwaySec) break
          origins.push(next)
          since = 0
        }
        idx = next
      }
    if (!loop && origins.length > 1) origins.pop()
    return origins
    }
    for (const dir of [0, 1] as Dir[]) {
      const depotId: DepotId = dir
      for (const originIdx of originsFor(dir)) {
        const vehicleIdx = pools[depotId].findIndex((vehicle) => (vehicle.readyAt ?? -Infinity) <= SHIFT_START)
        if (vehicleIdx < 0) break
        const [vehicle] = pools[depotId].splice(vehicleIdx, 1)
        const destinationIdx = dir === 0 ? n - 1 : 0
        const physical = Math.max(stationDwellSeconds(s, originIdx), openingDepart - SHIFT_START)
        const duty: Duty = {
          id: dutySerial++,
          num: vehicle.num,
          originDepot: depotId,
          launchIndex: launchSerial++,
          dir,
          destinationIdx,
          turnbackAt: null,
          scheduledShortTurn: false,
          plannedCycle: true,
          plan: {
            originIdx,
            departureAt: openingDepart,
            kind: loop ? 'loop' : 'full',
            started: false,
            trip: 1,
            originDwell: physical,
          },
          state: { type: 'dwell', t0: SHIFT_START, t1: openingDepart, idx: originIdx, physical },
          token: 0,
          stowed: false,
          pendingLap: false,
        }
        duties.push(duty)
        sims[depotId].fullRemaining++
        arm(duty, duty.state)
      }
      sims[depotId].lastDispatch = openingDepart
      scheduleDepot(depotId, nextLeave(openingDepart, depotId))
    }
    for (const depotId of [0, 1] as DepotId[]) {
      sims[depotId].fullRemaining = Math.max(0, fleetPlan.full[depotId] - sims[depotId].fullRemaining)
      sims[depotId].shortRemaining = fleetPlan.short[depotId]
      const headway = headwayMin(scenario, openingDepart)
      if (!scheduledShortTurns(s, depotId, headway, openingDepart)) continue
      sims[depotId].peakActive = true
      sims[depotId].nextShort = true
    }
  }
  for (let guard = 0; guard < 200000 && heap.length; guard++) {
    const event = popEvent()!
    if (event.at > now + 1e-4) break
    if (event.kind === 0) {
      const duty = duties.find((item) => item.id === event.dutyId)
      if (!duty || duty.token !== event.token || duty.stowed) continue
      onDuty(duty, event.at)
      continue
    }
    const sim = sims[event.depotId]
    if (sim.token !== event.token) continue
    const origin = depotStation(event.depotId)
    const lapSoon = duties.some((duty) =>
      !duty.stowed && duty.pendingLap && duty.dir === event.depotId &&
      duty.state.type === 'dwell' && duty.state.idx === origin &&
      duty.state.t1 <= event.at + 1,
    )
    if (lapSoon) continue
    const blockedUntil = duties.reduce<number | null>((soonest, duty) => {
      if (!blocksDepot(duty, event.depotId)) return soonest
      const until = duty.state.t1
      return soonest === null ? until : Math.min(soonest, until)
    }, null)
    if (blockedUntil !== null) {
      scheduleDepot(event.depotId, Math.max(event.at + 1e-3, blockedUntil))
      continue
    }
    launch(event.depotId, event.at)
  }

  const active = duties.filter((duty) => !duty.stowed).sort((a, b) => a.launchIndex - b.launchIndex)
  for (const duty of active) placeDuty(s, duty, now, gameToReal)
  // 回放只近似闭塞过程；接入时将同向运行列车拉开，避免初始车身重叠。
  {
    for (const dir of [0, 1] as Dir[]) {
      const trains = s.trains.filter((train) => train.dir === dir && train.state !== 'out' &&
        !['stored', 'awaiting_out', 'exiting'].includes(train.turnbackPhase ?? ''))
      for (let pass = 0; pass < trains.length * trains.length; pass++) {
        let adjusted = false
        trains.sort((a, b) => dir === 0 ? b.pos - a.pos : a.pos - b.pos)
        for (let i = 1; i <= (loop ? trains.length : trains.length - 1); i++) {
          const lead = trains[(i - 1) % trains.length]
          const train = trains[i % trains.length]
          let distance = dir === 0 ? lead.pos - train.pos : train.pos - lead.pos
          if (loop) distance = ((distance % s.geo!.total) + s.geo!.total) % s.geo!.total
          const safeDistance = TRAIN_LEN + BLOCK_LEN
          if (distance >= safeDistance - 0.01) continue
          if (train.state === 'run' && train.depotMovement === null) {
            train.speed = 0
            train.pos = lead.pos + (dir === 0 ? -1 : 1) * safeDistance
            if (loop) train.pos = ((train.pos % s.geo!.total) + s.geo!.total) % s.geo!.total
            adjusted = true
          } else if (lead.state === 'run' && lead.depotMovement === null) {
            lead.speed = 0
            lead.pos = train.pos + (dir === 0 ? 1 : -1) * safeDistance
            if (loop) lead.pos = ((lead.pos % s.geo!.total) + s.geo!.total) % s.geo!.total
            adjusted = true
          }
        }
        if (!adjusted) break
      }
      // 密集环线可能无法同时满足完整闭塞余量，至少消除接入时的车身重叠。
      for (let pass = 0; pass < trains.length * 2; pass++) {
        let adjusted = false
        trains.sort((a, b) => dir === 0 ? b.pos - a.pos : a.pos - b.pos)
        for (let i = 1; i <= (loop ? trains.length : trains.length - 1); i++) {
          const lead = trains[(i - 1) % trains.length]
          const train = trains[i % trains.length]
          let distance = dir === 0 ? lead.pos - train.pos : train.pos - lead.pos
          if (loop) distance = ((distance % s.geo!.total) + s.geo!.total) % s.geo!.total
          if (distance >= TRAIN_LEN + 2 || train.state !== 'run' || train.depotMovement !== null) continue
          train.speed = 0
          train.pos = lead.pos + (dir === 0 ? -1 : 1) * (TRAIN_LEN + 2)
          if (loop) train.pos = ((train.pos % s.geo!.total) + s.geo!.total) % s.geo!.total
          adjusted = true
        }
        if (!adjusted) break
      }
    }
  }
  for (const depot of s.depots) {
    const sim = sims[depot.id]
    depot.ready = pools[depot.id].map((vehicle) => ({
      num: vehicle.num,
      readyAt: vehicle.readyAt === undefined ? undefined : gameToReal(vehicle.readyAt),
      plannedCycle: vehicle.plannedCycle,
    }))
    depot.lastDispatchAt = gameToReal(sim.lastDispatch)
    depot.peakShortTurnActive = sim.peakActive
    depot.nextDepartureShortTurn = sim.nextShort
    depot.plannedFullRemaining = sim.fullRemaining
    depot.plannedShortRemaining = sim.shortRemaining
    depot.plannedShortNewRemaining = sim.shortNewRemaining
    depot.lastDispatchWasShort = sim.lastShort
    depot.plannedFullTarget = fleetPlan.full[depot.id]
    depot.plannedShortTarget = fleetPlan.short[depot.id]
    depot.shortTurnWindowStart = sim.windowStart
    depot.nextDispatchAt = gameToReal(sim.nextDispatch)
    s.nextDep[depot.id] = depot.nextDispatchAt
    if (sim.lastService > -Infinity) depot.lastServiceDepartureAt = gameToReal(sim.lastService)
    if (sim.shortReturnSlots?.length) depot.shortReturnSlots = sim.shortReturnSlots
  }
}

function earlier(a: SimEvent, b: SimEvent): boolean {
  if (a.at !== b.at) return a.at < b.at
  if (a.kind !== b.kind) return a.kind < b.kind
  if (a.depotId !== b.depotId) return a.depotId < b.depotId
  return a.dutyId < b.dutyId
}

function placeDuty(
  s: GameState,
  duty: {
    num: number
    originDepot: DepotId
    dir: Dir
    destinationIdx: number
    turnbackAt: number | null
    scheduledShortTurn: boolean
    shortTurnCycleTarget?: number | null
    plannedCycle?: boolean
    pendingLap: boolean
    plan: TripPlan
    state: DutyState
  },
  now: number,
  gameToReal: (game: number) => number,
) {
  const train = blankTrain(s, duty)
  train.shortTurnCycleTarget = duty.shortTurnCycleTarget ?? null
  train.plannedCycle = duty.plannedCycle ?? false
  const state = duty.state
  const cruise = s.line!.cruise
  if (state.type === 'approach') {
    const distance = depotApproachDistance(s, duty.originDepot)
    const travel = plannedRunSeconds(s, distance)
    const waiting = now + 1e-3 < state.t1 && now - state.t0 >= travel - 1e-3
    const progress = integrateRunProgress(cruise, distance, Math.min(now, state.t0 + travel) - state.t0)
    const start = duty.originDepot === 0
      ? -DEPOT_APPROACH
      : s.line!.loop
        ? s.geo!.km[s.depots[duty.originDepot].stationIdx] + DEPOT_APPROACH
        : s.geo!.total + DEPOT_APPROACH
    const arrived = duty.dir === 0 ? start + progress.covered : start - progress.covered
    // 站台仍有车时，出库车停在站台外一个车长，避免和正在清客回库的车叠在同一点。
    train.pos = waiting ? arrived + (duty.dir === 0 ? -TRAIN_LEN : TRAIN_LEN) : arrived
    train.speed = waiting ? 0 : progress.speed
    train.state = 'run'
    train.depotMovement = 'outbound'
    train.stopIdx = duty.plan.originIdx
    train.nextStopIdx = duty.plan.originIdx
    train.statusNote = duty.scheduledShortTurn
      ? `小交路，终到${s.line!.stations[duty.destinationIdx].name}`
      : '列车正从车库驶出'
  } else if (state.type === 'run') {
    const distance = sectionRunDistance(s, state.fromIdx, state.toIdx, duty.dir)
    const progress = integrateRunProgress(cruise, distance, now - state.t0)
    const from = stationStopPosition(s, state.fromIdx, duty.dir)
    train.pos = s.line!.loop
      ? ((duty.dir === 0 ? from + progress.covered : from - progress.covered) % s.geo!.total + s.geo!.total) % s.geo!.total
      : duty.dir === 0 ? from + progress.covered : from - progress.covered
    train.speed = progress.speed
    train.state = 'run'
    train.stopIdx = state.fromIdx
    train.nextStopIdx = state.toIdx
    train.departAt = state.t0
    train.statusNote = duty.scheduledShortTurn
      ? `小交路，终到${s.line!.stations[duty.destinationIdx].name}`
      : '正常运行'
  } else if (state.type === 'dwell') {
    train.pos = stationStopPosition(s, state.idx, duty.dir)
    train.speed = 0
    train.state = 'dwell'
    train.stopIdx = state.idx
    train.nextStopIdx = state.idx
    train.lastArrival = gameToReal(state.t0)
    const elapsed = now - state.t0
    if (elapsed < state.physical - 1e-6) {
      train.dwellTotal = state.physical
      train.dwellT = state.physical - elapsed
      train.statusNote = '正常乘降'
    } else {
      train.dwellTotal = state.physical
      train.dwellT = 0
      train.statusNote = '车门已关，等待运行图发车时刻'
    }
  } else if (state.type === 'entry-hold') {
    const distance = entrySignalStopDistance(s, state.idx, duty.dir)
    const sign = duty.dir === 0 ? -1 : 1
    const ahead = s.trains.filter((other) =>
      other.dir === duty.dir && other.nextStopIdx === state.idx && other.speed === 0 &&
      other.statusNote === '入站信号红灯，停车等待',
    ).length
    let pos = s.geo!.km[state.idx] + sign * (distance + ahead * (TRAIN_LEN + 20))
    if (s.line!.loop) pos = ((pos % s.geo!.total) + s.geo!.total) % s.geo!.total
    const prev = (state.idx + (duty.dir === 0 ? -1 : 1) + s.stations.length) % s.stations.length
    train.pos = pos
    train.speed = 0
    train.state = 'run'
    train.stopIdx = prev
    train.nextStopIdx = state.idx
    train.statusNote = '入站信号红灯，停车等待'
  } else if (state.type === 'tb-platform' || state.type === 'tb-entering') {
    train.pos = stationStopPosition(s, state.idx, duty.dir)
    train.speed = 0
    train.state = 'turnback'
    train.turnbackPhase = state.type === 'tb-platform' ? 'platform' : 'entering'
    train.turnbackAt = state.idx
    train.turnbackReadyAt = gameToReal(state.t1)
    train.stopIdx = state.idx
    train.nextStopIdx = state.idx
    train.pax = 0
    train.statusNote = state.type === 'tb-platform' ? '小交路终到清客，车门开启' : '折返进路锁闭，驶入存放线'
    if (state.type === 'tb-entering') {
      const facility = s.turnbacks.find((item) => item.stationIdx === state.idx)
      if (facility) {
        facility.sidingBlock.reservedBy = train.id
        facility.route = { kind: 'to_siding', trainId: train.id, dir: duty.dir, releaseAt: gameToReal(state.t1) }
      }
    }
  } else if (state.type === 'tb-stored' || state.type === 'tb-exiting') {
    train.pos = stationStopPosition(s, state.idx, duty.dir)
    train.speed = 0
    train.state = 'turnback'
    train.turnbackPhase = state.type === 'tb-stored' ? 'stored' : 'exiting'
    train.turnbackAt = state.idx
    train.turnbackReadyAt = state.type === 'tb-stored' ? gameToReal(state.t1) : gameToReal(state.t0)
    train.stopIdx = state.idx
    train.nextStopIdx = state.idx
    train.pax = 0
    train.scheduledShortTurn = duty.scheduledShortTurn
    train.statusNote = state.type === 'tb-stored'
      ? `存放线占用，1分钟换端整备中，换端后终到${s.line!.stations[duty.destinationIdx].name}`
      : `折返进路锁闭，准备进入${duty.dir === 0 ? '下行' : '上行'}正线`
    const facility = s.turnbacks.find((item) => item.stationIdx === state.idx)
    if (facility) {
      facility.sidingBlock.occupiedBy = train.id
      facility.route = state.type === 'tb-exiting'
        ? { kind: 'to_mainline', trainId: train.id, dir: duty.dir, releaseAt: gameToReal(state.t1) }
        : null
    }
  } else if (state.type === 'inbound-dwell' || state.type === 'inbound-run') {
    train.toDepot = true
    train.returnCleared = true
    train.returnDepot = state.depotId
    train.returnReason = 'service'
    train.depotMovement = 'inbound'
    train.pax = 0
    train.scheduledShortTurn = false
    train.turnbackAt = null
    train.turnbackPhase = null
    if (state.type === 'inbound-dwell') {
      train.pos = stationStopPosition(s, state.idx, duty.dir)
      train.speed = 0
      train.state = 'dwell'
      train.stopIdx = state.idx
      train.nextStopIdx = state.idx
      const remain = state.t1 - now
      train.dwellTotal = TERMINUS_DWELL
      train.dwellT = Math.max(0, remain)
      train.statusNote = '终到清客，准备回库'
    } else {
      const distance = Math.abs(state.toPos - state.fromPos)
      const progress = integrateRunProgress(cruise, distance, now - state.t0)
      const sign = state.toPos >= state.fromPos ? 1 : -1
      train.pos = state.fromPos + sign * progress.covered
      train.speed = progress.speed
      train.state = 'run'
      train.stopIdx = duty.plan.originIdx
      train.nextStopIdx = duty.plan.originIdx
      train.statusNote = '终到列车驶入车库'
    }
  }
  assignServicePlan(s, train, duty.plan.originIdx, duty.plan.departureAt, duty.plan.kind, duty.plan.originDwell)
  if (train.servicePlan) {
    // 环线接续车还停在始发站时，新交路尚未开始，车库不能再补一列。
    train.servicePlan.started = duty.pendingLap ? false : duty.plan.started
    train.servicePlan.trip = duty.pendingLap ? duty.plan.trip + 1 : duty.plan.trip
  }
  s.trains.push(train)
}

function blankTrain(s: GameState, duty: {
  num: number
  originDepot: DepotId
  dir: Dir
  destinationIdx: number
  turnbackAt: number | null
  scheduledShortTurn: boolean
}): TrainState {
  const train: TrainState = {
    id: `t${s.seq++}`,
    num: duty.num,
    dir: duty.dir,
    originDepot: duty.originDepot,
    pos: 0,
    speed: 0,
    state: 'run',
    dwellT: 0,
    dwellTotal: 0,
    pax: 0,
    cap: s.line!.cap,
    skip: false,
    expressStops: null,
    fault: null,
    stopIdx: 0,
    nextStopIdx: 0,
    depotMovement: null,
    toDepot: false,
    returnDepot: null,
    returnCleared: false,
    returnReason: null,
    statusNote: '正常运行',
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
    turnbackAt: duty.turnbackAt,
    turnbackPhase: null,
    turnbackReadyAt: 0,
    destinationIdx: duty.destinationIdx,
    scheduledShortTurn: duty.scheduledShortTurn,
    servicePlan: null,
  }
  return train
}
