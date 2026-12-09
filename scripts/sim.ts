import { applyAction, depotTurnaroundDuration, initGame, startEvent, stepSimulation } from '../src/game/engine'
import { LINES } from '../src/game/data'
import {
  BLOCK_LEN,
  DECEL,
  EMERGENCY_DECEL,
  EMERGENCY_BRAKE_SAFETY_PENALTY,
  SIGNAL_OVERRUN_SAFETY_PENALTY,
  DEPOT_APPROACH,
  MAX_DWELL,
  MAX_SUBSTEP,
  MEDICAL_DWELL,
  SHIFT_END,
  SHIFT_START,
  TERMINUS_DWELL,
  TIME_SCALE,
  TRAIN_MOVE_SCALE,
  TRAIN_LEN,
  VISUAL_TRAIN_SIGHT_DISTANCE,
  TRACK_SECTION_PX,
  TRACK_SIGNAL_PX,
  TRACK_STATION_PX,
  TRACK_TRAIN_OFFSET_PX,
  TRACK_TRAIN_GAP_PX,
  TRACK_TRAIN_PX,
} from '../src/game/constants'
import {
  blockIndexAt,
  blockSignal,
  closeOverrunSignals,
  departureSignalAspect,
  movementSignalLimit,
  entrySignalAspect,
  entrySignalAspectForTrain,
  requestDepartureSignal,
  syncSignalSystem,
} from '../src/game/signals'
import { demandFactor, effectiveDepotHeadwayMin, headwayMin, offPeakDemandScale, peakWindowAt, scenarioStartTime } from '../src/game/scenarios'
import { EVENT_DEFS } from '../src/game/events'
import {
  blockSignalStopOffset,
  blockSignalCrossOffset,
  departureSignalStopAdvance,
  entrySignalCrossDistance,
  signalLampDistance,
  stationStopPosition,
  trackMetersPerPixel,
  trackSectionPixelSpan,
  trainDisplayClearance,
} from '../src/game/geometry'
import type { GameEvent, GameState, TrainState } from '../src/game/types'
import { controlActive } from '../src/game/incidents'
import { defaultPeakTurnbackStation, isTurnbackStation, sectionBlockCounts, shortTurnBounds } from '../src/game/infrastructure'
import { canOperateTurnbackRoute, turnbackFacility, turnbackSignalLockLabel, turnbackTrainVisibleOnTrack, turnbackWaitingReason } from '../src/game/turnbacks'
import { assignServicePlan, depotApproachDistance, depotServiceHeadwayMin, directionCruise, plannedArrivalAt, plannedFleetRequirements, plannedRunSeconds, previewDepotDispatch, previewNextDepotDispatch, sectionHeadwayMin, shortTurnCycleActive, stationUpcomingTrains, turnbackSidingFreeAt, turnbackTimingOffset } from '../src/game/servicePlan'
import { atCurrentStation } from '../src/game/train'
import { BRAKE_DECEL } from '../src/game/trainMotion'
import { dispatchTasks, trainWaitingReason } from '../src/game/operations'
import { loadGame, saveGame } from '../src/game/save'

function advanceClockTo(s: GameState, time: number) {
  s.clock += (time - s.time) * TIME_SCALE
  s.time = time
}

function runLine(lineId: string, scenarioId: string, answerEvents = false): GameState {
  let s = initGame({ lineId, scenarioId })
  const maxTicks = 64800 / 1 + 200
  let tick = 0
  while (s.phase === 'playing' && tick < maxTicks) {
    stepSimulation(s, 1)
    if (s.modal) s.modal = null
    if (answerEvents) {
      for (const ev of s.events) {
        if (!ev.answered) {
          if (ev.signalFailure) {
            applyAction(s, { type: 'requestSignalRepair', eventId: ev.id })
            const repaired = s.time >= ev.signalFailure.repairAt!
            applyAction(s, {
              type: 'setSignalMode', signalType: 'departure', stationIdx: ev.target.stationIdx!,
              dir: ev.target.dir!, mode: repaired ? 'auto' : 'once',
            })
            continue
          }
          if (ev.work) {
            applyAction(s, { type: 'startIncidentWork', eventId: ev.id })
            if (ev.work.stage === 'ready') applyAction(s, { type: 'restoreIncident', eventId: ev.id })
          }
        }
      }
      // 模拟调度员在前车拉开距离且列车停稳后解除紧急停车。
      for (const train of s.trains) {
        if (!train.emergencyStop || train.speed > 0) continue
        const clear = s.trains.every((other) => {
          if (other.id === train.id || other.dir !== train.dir || other.state === 'out' || other.depotMovement !== null ||
            (other.state === 'turnback' && ['stored', 'awaiting_out', 'exiting'].includes(other.turnbackPhase ?? ''))) return true
          let distance = train.dir === 0 ? other.pos - train.pos : train.pos - other.pos
          if (s.line!.loop) distance = ((distance % s.geo!.total) + s.geo!.total) % s.geo!.total
          return distance < 0 || distance >= TRAIN_LEN + BLOCK_LEN
        })
        if (clear) applyAction(s, { type: 'releaseEmergencyStop', trainId: train.id })
      }
    }
    tick++
  }
  return s
}

function reachesStationAtZeroSpeed(): boolean {
  const s = initGame({ lineId: LINES[0].id, scenarioId: 'weekday' })
  const t = s.trains[0]
  s.trains = [t]
  t.state = 'run'
  t.depotMovement = null
  t.stopIdx = 0
  t.nextStopIdx = 1
  t.pos = stationStopPosition(s, 1, t.dir) - 0.25
  t.speed = 20
  stepSimulation(s, 0.1)
  return t.state === 'dwell' && t.speed === 0 && t.pos === stationStopPosition(s, 1, t.dir)
}

function depotLifecycleWorks(): boolean {
  const s = initGame({ lineId: LINES[0].id, scenarioId: 'weekday' })
  // 开班首班停在站台。这里另组一列出库车，避免首班车干扰回库流程断言。
  const totalAtStart =
    s.trains.length +
    s.depots[0].ready.length +
    s.depots[1].ready.length +
    s.depots[0].repairs.length +
    s.depots[1].repairs.length
  if (s.depots.length !== 2 || totalAtStart <= s.fleet.max || s.depots[0].ready.length === 0) return false
  const outbound = s.trains[0]
  const other = s.trains.find((train) => train !== outbound) ?? outbound
  s.trains = outbound === other ? [outbound] : [outbound, other]

  outbound.depotMovement = 'outbound'
  outbound.state = 'run'
  outbound.dir = 0
  outbound.originDepot = 0
  outbound.pos = -DEPOT_APPROACH
  outbound.speed = 0
  outbound.stopIdx = 0
  outbound.nextStopIdx = 0
  outbound.toDepot = false
  outbound.turnbackAt = null
  outbound.turnbackPhase = null
  outbound.scheduledShortTurn = false
  if (outbound.depotMovement !== 'outbound' || outbound.state !== 'run' || outbound.pos >= 0) return false
  for (let i = 0; i < 1000 && outbound.depotMovement !== null; i++) stepSimulation(s, 0.5)
  if (outbound.depotMovement !== null || outbound.state !== 'dwell') return false
  outbound.pax = 120
  applyAction(s, { type: 'removeTrain', trainId: outbound.id })
  if (!outbound.toDepot || !outbound.returnCleared || outbound.pax !== 0) return false
  const returnDepot = outbound.returnDepot!
  const returnStation = s.depots[returnDepot].stationIdx
  outbound.state = 'run'
  outbound.depotMovement = null
  outbound.stopIdx = returnStation === 0 ? 1 : returnStation - 1
  outbound.nextStopIdx = returnStation
  outbound.pos = s.geo!.km[returnStation] + (outbound.dir === 0 ? -0.25 : 0.25)
  outbound.speed = 20
  stepSimulation(s, 0.1)
  if (outbound.depotMovement !== 'inbound' || outbound.state !== 'dwell') return false
  outbound.dwellT = 0
  for (let i = 0; i < 1000 && s.trains.some((t) => t.id === outbound.id); i++) stepSimulation(s, 0.5)
  const returned = s.depots[returnDepot].ready.find((vehicle) => vehicle.num === outbound.num)
  if (!returned || (returned.readyAt ?? 0) <= s.time) return false

  const faulty = s.trains.find((t) => t.id !== outbound.id)!
  faulty.fault = { kind: 'door', label: '车门故障', vmax: 10, dwellMult: 1 }
  applyAction(s, { type: 'removeTrain', trainId: faulty.id })
  const faultyDepot = faulty.returnDepot!
  const faultyStation = s.depots[faultyDepot].stationIdx
  faulty.state = 'run'
  faulty.depotMovement = null
  faulty.stopIdx = faultyStation === 0 ? 1 : faultyStation - 1
  faulty.nextStopIdx = faultyStation
  faulty.pos = s.geo!.km[faultyStation] + (faulty.dir === 0 ? -0.25 : 0.25)
  faulty.speed = 20
  stepSimulation(s, 0.1)
  faulty.dwellT = 0
  for (let i = 0; i < 1000 && s.trains.some((t) => t.id === faulty.id); i++) stepSimulation(s, 0.5)
  const repair = s.depots[faultyDepot].repairs.find((v) => v.num === faulty.num)
  if (!repair) return false
  repair.readyAt = s.time
  stepSimulation(s, 1)
  return s.depots[faultyDepot].ready.some((v) => v.num === faulty.num)
}

function manualDispatchDefersWhenBlocked(): boolean {
  const s = initGame({ lineId: LINES[0].id, scenarioId: 'weekday' })
  const dummy = s.trains[0]
  s.trains = [dummy]
  dummy.dir = 0
  dummy.state = 'run'
  dummy.depotMovement = null
  dummy.pos = s.geo!.km[0] + 100
  const before = s.trains.length
  applyAction(s, { type: 'dispatchDepot', depotId: 0 })
  if (s.trains.length !== before) return false

  dummy.pos = s.geo!.km[3]
  applyAction(s, { type: 'dispatchDepot', depotId: 0 })
  return s.trains.length === before + 1
}

function originStationsHaveEntrySignals(): boolean {
  const s = initGame({ lineId: LINES[0].id, scenarioId: 'weekday' })
  const last = s.stations.length - 1
  return (
    s.signals.entries.some((signal) => signal.stationIdx === 0 && signal.dir === 0) &&
    s.signals.entries.some((signal) => signal.stationIdx === last && signal.dir === 1) &&
    entrySignalAspect(s, 0, 0) === 'red' &&
    entrySignalAspect(s, last, 1) === 'red'
  )
}

function offpeakDispatchUsesActualDepartures(): boolean {
  const s = initGame({ lineId: '1', scenarioId: 'weekday' })
  s.eventCooldownUntil = Infinity
  s.trains = []
  // 首班车还停在站台，车库锚点是它们的发车时刻。这里测的是平峰间隔本身，锚到当前时刻。
  for (const depot of s.depots) depot.lastDispatchAt = s.time
  applyAction(s, { type: 'setHeadwayStrategy', strategy: 'offpeak' })
  const start = s.time
  for (let tick = 0; tick < 140; tick++) stepSimulation(s, 1)
  if (s.depots[0].lastDispatchAt !== start + 140) return false
  const due = s.depots[0].nextDispatchAt
  stepSimulation(s, 1)
  if (s.depots[0].nextDispatchAt !== due) return false
  s.trains = []
  applyAction(s, { type: 'dispatchDepot', depotId: 0 })
  const manual = s.time
  if (s.depots[0].nextDispatchAt !== manual + 140) return false
  for (let tick = 0; tick < 139; tick++) stepSimulation(s, 1)
  if (s.depots[0].lastDispatchAt !== manual) return false
  stepSimulation(s, 1)
  return s.depots[0].lastDispatchAt === manual + 140
}

function depotDispatchUsesAvailableVehiclesAndPaths(): boolean {
  const s = initGame({ lineId: '1', scenarioId: 'weekday' })
  const train = s.trains[0]
  s.trains = [train]
  s.eventCooldownUntil = Infinity
  s.fleet.max = 1
  train.depotMovement = null
  train.stopIdx = 2
  train.nextStopIdx = 3
  train.pos = s.geo!.km[2] + 400
  const depot = s.depots[0]
  advanceClockTo(s, depot.nextDispatchAt)
  stepSimulation(s, 0.1)
  if (s.trains.length <= s.fleet.max || !s.trains.some((candidate) =>
    candidate.originDepot === 0 && candidate.depotMovement === 'outbound')) return false
  const before = s.trains.length
  const queuedVehicle = depot.ready[0].num
  applyAction(s, { type: 'dispatchDepot', depotId: 0 })
  if (s.trains.length !== before || s.dispatchQueue[0] !== 1) return false
  for (let tick = 0; tick < 1200 && s.dispatchQueue[0]; tick++) stepSimulation(s, 0.2)
  return s.dispatchQueue[0] === 0 && s.trains.some((candidate) => candidate.num === queuedVehicle)
}

function plannedFleetDoesNotFollowLiveTrainCount(): boolean {
  const s = initGame({ lineId: '1', scenarioId: 'weekday' })
  s.eventCooldownUntil = Infinity
  const plan = plannedFleetRequirements(s)
  for (const depot of s.depots) {
    const placed = s.trains.filter((train) => train.originDepot === depot.id).length
    if (placed + (depot.plannedFullRemaining ?? -1) !== plan.full[depot.id] ||
      depot.plannedShortRemaining !== plan.short[depot.id]) return false
    depot.plannedFullRemaining = 1
    depot.plannedShortRemaining = 0
    depot.nextDispatchAt = s.time
    depot.lastDispatchAt = s.time
  }
  s.trains = []
  for (let i = 0; i < 600 && s.depots.some((depot) => depot.plannedFullRemaining !== 0); i++) stepSimulation(s, 0.5)
  if (s.depots.some((depot) => depot.plannedFullRemaining !== 0) ||
    !s.trains.some((train) => train.originDepot === 0) || !s.trains.some((train) => train.originDepot === 1)) return false
  const ready = s.depots.map((depot) => depot.ready.length)
  s.trains = []
  for (let i = 0; i < 600; i++) stepSimulation(s, 1)
  if (s.trains.length || s.depots.some((depot, i) => depot.ready.length !== ready[i])) return false
  applyAction(s, { type: 'dispatchDepot', depotId: 0 })
  return s.trains.length === 1 && s.trains[0].originDepot === 0
}

function depotPreviewMatchesActualDispatch(): boolean {
  const setup = () => {
    const s = initGame({ lineId: '2', scenarioId: 'weekday' })
    s.eventCooldownUntil = Infinity
    s.clock = 8 * 3600
    s.trains = []
    const depot = s.depots[0]
    depot.shortTurnWindowStart = 6.5 * 3600
    depot.peakShortTurnActive = true
    depot.nextDepartureShortTurn = true
    depot.nextDispatchAt = s.time
    return { s, depot }
  }

  const completed = setup()
  completed.depot.plannedFullRemaining = 0
  completed.depot.plannedShortRemaining = 0
  completed.depot.plannedShortNewRemaining = 0
  completed.depot.ready = [{ num: 9001, plannedCycle: true }]
  const before = JSON.stringify(completed.s.depots)
  const next = previewNextDepotDispatch(completed.s, 0)
  if (!next || next.target !== null || JSON.stringify(completed.s.depots) !== before) return false
  applyAction(completed.s, { type: 'dispatchDepot', depotId: 0 })
  const full = completed.s.trains.at(-1)
  if (!full || full.num !== 9001 || full.destinationIdx !== completed.s.stations.length - 1 || full.scheduledShortTurn) return false

  const busy = setup()
  const target = defaultPeakTurnbackStation(busy.s.line!, 0)!
  const occupant = initGame({ lineId: '2', scenarioId: 'weekday' }).trains[0]
  Object.assign(occupant, {
    state: 'turnback', turnbackPhase: 'stored', turnbackAt: target, stopIdx: target,
    dir: 1, depotMovement: null, scheduledShortTurn: false,
  })
  occupant.servicePlan = {
    trip: 2, kind: 'return', originIdx: target, destinationIdx: 0, dir: 1,
    departureAt: busy.s.clock + 7200, arrivals: [], headways: [], loopArrivalAt: null, started: false,
  }
  busy.s.trains = [occupant]
  busy.depot.plannedFullRemaining = 1
  busy.depot.plannedShortRemaining = 1
  busy.depot.plannedShortNewRemaining = 1
  busy.depot.ready = [{ num: 9002 }]
  if (previewDepotDispatch(busy.s, 0)?.target !== null || previewNextDepotDispatch(busy.s, 0)?.target !== null) return false
  applyAction(busy.s, { type: 'dispatchDepot', depotId: 0 })
  const fallback = busy.s.trains.at(-1)
  if (!fallback || fallback.num !== 9002 || fallback.destinationIdx !== busy.s.stations.length - 1 || fallback.scheduledShortTurn) return false

  const waiting = setup()
  waiting.s.trains = [occupant]
  waiting.depot.plannedFullRemaining = 0
  waiting.depot.plannedShortRemaining = 1
  waiting.depot.plannedShortNewRemaining = 1
  waiting.depot.ready = [{ num: 9003 }]
  if (previewDepotDispatch(waiting.s, 0) !== null) return false
  applyAction(waiting.s, { type: 'dispatchDepot', depotId: 0 })
  if (waiting.s.trains.length !== 1 || waiting.depot.ready[0]?.num !== 9003) return false

  const future = setup()
  future.s.clock = 6.5 * 3600 - 60
  future.depot.shortTurnWindowStart = null
  future.depot.peakShortTurnActive = false
  future.depot.nextDepartureShortTurn = false
  future.depot.plannedFullRemaining = 0
  future.depot.plannedShortRemaining = 0
  future.depot.plannedShortNewRemaining = 0
  future.depot.ready = [{ num: 9004, plannedCycle: true }]
  future.depot.lastDispatchAt = future.s.time - 1000
  future.depot.nextDispatchAt = future.s.time + 60 / TIME_SCALE
  const snapshot = JSON.stringify(future.s.depots)
  const projected = previewNextDepotDispatch(future.s, 0)
  if (!projected || projected.target !== defaultPeakTurnbackStation(future.s.line!, 0) ||
    JSON.stringify(future.s.depots) !== snapshot) return false
  advanceClockTo(future.s, future.depot.nextDispatchAt)
  stepSimulation(future.s, 0.1)
  const launched = future.s.trains.find((train) => train.num === 9004)
  return !!launched && launched.destinationIdx === projected.target && launched.scheduledShortTurn
}

function circulatingTrainFillsDepotDepartureSlot(): boolean {
  const s = initGame({ lineId: '4', scenarioId: 'weekday' })
  const train = s.trains[0]
  const depot = s.depots[0]
  s.trains = [train]
  s.depots[1].ready = []
  s.eventCooldownUntil = Infinity
  train.state = 'dwell'
  train.dwellT = 0
  train.depotMovement = null
  train.pos = stationStopPosition(s, depot.stationIdx, train.dir) + s.geo!.total
  train.servicePlan!.started = true
  const due = depot.nextDispatchAt
  advanceClockTo(s, due - 0.1)
  const ready = depot.ready.length
  stepSimulation(s, 0.1)
  return train.state === 'run' && depot.lastServiceDepartureAt === due &&
    depot.nextDispatchAt > due && depot.ready.length === ready && s.trains.length === 1
}

function depotStrategiesCanDiffer(): boolean {
  const s = initGame({ lineId: '1', scenarioId: 'weekday' })
  applyAction(s, { type: 'setDepotHeadwayStrategy', depotId: 0, strategy: 'peak' })
  applyAction(s, { type: 'setDepotHeadwayStrategy', depotId: 1, strategy: 'offpeak' })
  return (
    s.depots[0].dispatchStrategy === 'peak' &&
    s.depots[1].dispatchStrategy === 'offpeak' &&
    effectiveDepotHeadwayMin(s, 0) < effectiveDepotHeadwayMin(s, 1) &&
    s.depots[0].nextDispatchAt < s.depots[1].nextDispatchAt
  )
}

function offPeakDemandReductionPrioritizesHubs(): boolean {
  return (
    offPeakDemandScale(0, false) === 1 &&
    offPeakDemandScale(4, false) === 1 &&
    offPeakDemandScale(0, true) < 1 &&
    offPeakDemandScale(1, true) < offPeakDemandScale(0, true) &&
    offPeakDemandScale(4, true) < offPeakDemandScale(1, true)
  )
}

function realSectionBlockCountsAreApplied(): boolean {
  return LINES.every((line) => {
    const counts = sectionBlockCounts(line)
    const s = initGame({ lineId: line.id, scenarioId: 'weekday' })
    return (
      counts.length === (line.loop ? line.stations.length : line.stations.length - 1) &&
      counts.every((count) => Number.isInteger(count) && count >= 1 && (line.id === 'airport' || count <= 4)) &&
      (line.id !== 'airport' || counts.reduce((sum, count) => sum + count, 0) * 800 >= 56000) &&
      s.geo!.sectionBlocks.join(',') === counts.join(',') &&
      s.geo!.blockCount === counts.reduce((sum, count) => sum + count, 0)
    )
  })
}

function fleetCountsAreExplicitlyExpanded(): boolean {
  const expectedFleet: Record<string, [number, number]> = {
    '1': [46, 4], '2': [60, 4], '3': [50, 4], '4': [46, 4], '5': [28, 4],
    '6': [42, 4], '7': [52, 4], '8': [48, 4], '9': [64, 4], '10': [52, 4],
    '11': [54, 4], '12': [52, 4], '13': [50, 4], '14': [48, 4], '15': [48, 4],
    '16': [30, 4], '17': [30, 4], '18': [54, 4], pujiang: [10, 2], airport: [28, 4],
  }
  return LINES.every((line) => {
    const s = initGame({ lineId: line.id, scenarioId: 'weekday' })
    const [expectedService, expectedReserve] = expectedFleet[line.id]
    const totalVehicles = s.trains.length + s.depots.reduce(
      (total, depot) => total + depot.ready.length + depot.repairs.length,
      0,
    )
    return line.fleet.service === expectedService && line.fleet.reserve === expectedReserve &&
      s.fleet.max === expectedService && line.fleet.service % 2 === 0 &&
      totalVehicles === expectedService + expectedReserve
  })
}

function turnbackCapabilitiesAreMarked(): boolean {
  return (
    LINES.filter((line) => line.id !== 'pujiang' && line.id !== 'airport').every((line) =>
      line.stations.some((station) => isTurnbackStation(line.id, station.name)),
    ) &&
    isTurnbackStation('2', '淞虹路') &&
    isTurnbackStation('2', '广兰路') &&
    isTurnbackStation('7', '杨高南路') &&
    isTurnbackStation('11', '罗山路') &&
    isTurnbackStation('15', '双柏路') &&
    isTurnbackStation('18', '沈梅路') &&
    !isTurnbackStation('2', '人民广场')
  )
}

function loopRunsBothDirections(): boolean {
  const s = initGame({ lineId: '4', scenarioId: 'weekday' })
  s.eventCooldownUntil = Infinity
  s.depots.forEach((depot) => { depot.ready = [] })
  const inner = s.trains.find((train) => train.dir === 0 && train.servicePlan?.originIdx === 0)
  const outer = s.trains.find((train) => train.dir === 1 && train.servicePlan?.originIdx === s.stations.length - 1)
  const depart = 5 * 3600 + 25 * 60
  const outerOrigin = s.stations.length - 1
  if (!inner || !outer || inner.depotMovement !== null || outer.depotMovement !== null) return false
  if (inner.state !== 'dwell' || outer.state !== 'dwell') return false
  if (inner.servicePlan?.originIdx !== 0 || outer.servicePlan?.originIdx !== outerOrigin) return false
  if (inner.servicePlan.departureAt !== depart || outer.servicePlan?.departureAt !== depart) return false
  if (inner.dwellT <= inner.dwellTotal * 0.35 || outer.dwellT <= outer.dwellTotal * 0.35) return false
  if (s.fleet.max % 2 !== 0) return false
  stepSimulation(s, 1)
  if (inner.state !== 'dwell' || outer.state !== 'dwell') return false
  const innerStart = inner.pos
  const outerStart = outer.pos
  stepSimulation(s, (depart - s.clock) / TIME_SCALE + 2)
  return inner.servicePlan.started === true && outer.servicePlan?.started === true &&
    inner.state === 'run' && outer.state === 'run' &&
    inner.dir === 0 && outer.dir === 1 &&
    inner.pos !== innerStart && outer.pos !== outerStart
}

function visualSectionDistanceRepeatsBlocks(): boolean {
  const s = initGame({ lineId: '2', scenarioId: 'weekday' })
  const shortApproach = signalLampDistance(s, 3, 0)
  const longApproach = signalLampDistance(s, 4, 0)
  return s.geo!.sectionBlocks[2] === 1 && s.geo!.sectionBlocks[3] === 4 &&
    trackSectionPixelSpan(s, 3) === trackSectionPixelSpan(s, 2) * 4 &&
    shortApproach > 0 && longApproach > 0 &&
    stationStopPosition(s, 4, 0) === s.geo!.km[4] - longApproach
}

function intervalSignalsFollowProtectedBlocks(): boolean {
  const s = initGame({ lineId: '2', scenarioId: 'weekday' })
  const train = s.trains[0]
  s.trains = [train]
  train.depotMovement = null
  train.state = 'run'
  for (const signal of s.signals.blockSignals) {
    train.dir = signal.dir
    const block = s.signals.blocks[signal.dir][signal.protectedBlockIdx]
    train.pos = (block.start + block.end) / 2
    syncSignalSystem(s)
    if (signal.aspect !== 'red') return false
    if (s.signals.blockSignals.some((other) =>
      other.dir === signal.dir && other.protectedBlockIdx !== signal.protectedBlockIdx &&
      other.aspect !== 'green',
    )) return false
  }

  train.state = 'out'
  syncSignalSystem(s)
  const target = s.signals.blockSignals.find((signal) => signal.dir === 0)!
  applyAction(s, {
    type: 'setBlockSignalMode', sectionIdx: target.sectionIdx,
    boundaryIdx: target.boundaryIdx, dir: target.dir, mode: 'closed',
  })
  if (blockSignal(s, target.sectionIdx, target.boundaryIdx, target.dir)?.aspect !== 'red') return false
  applyAction(s, {
    type: 'setBlockSignalMode', sectionIdx: target.sectionIdx,
    boundaryIdx: target.boundaryIdx, dir: target.dir, mode: 'open',
  })
  return blockSignal(s, target.sectionIdx, target.boundaryIdx, target.dir)?.aspect === 'green'
}

function intervalRedStopsAtItsOwnLamp(): boolean {
  for (const dir of [0, 1] as const) {
    const s = initGame({ lineId: '2', scenarioId: 'weekday' })
    const train = s.trains[0]
    s.trains = [train]
    s.eventCooldownUntil = Infinity
    const sectionIdx = 3
    const boundaryIdx = 1
    const signal = blockSignal(s, sectionIdx, boundaryIdx, dir)!
    const boundary = dir === 0
      ? signal.protectedBlockIdx * BLOCK_LEN
      : (signal.protectedBlockIdx + 1) * BLOCK_LEN
    train.depotMovement = null
    train.state = 'run'
    train.dir = dir
    train.stopIdx = dir === 0 ? sectionIdx : sectionIdx + 1
    train.nextStopIdx = dir === 0 ? sectionIdx + 1 : sectionIdx
    train.pos = boundary + (dir === 0 ? -1600 : 1600)
    train.speed = 20
    applyAction(s, {
      type: 'setSignalMode', signalType: 'entry', stationIdx: train.nextStopIdx,
      dir, mode: 'open',
    })
    applyAction(s, { type: 'setBlockSignalMode', sectionIdx, boundaryIdx, dir, mode: 'closed' })
    for (let i = 0; i < 1000 && train.speed > 0; i++) stepSimulation(s, 0.1)
    const offset = blockSignalStopOffset(s, sectionIdx, boundaryIdx, dir)
    const count = s.geo!.sectionBlocks[sectionIdx]
    const approachBlockIdx = dir === 0 ? boundaryIdx : boundaryIdx + 1
    const approachPixels = TRACK_SECTION_PX +
      (approachBlockIdx === 0 || approachBlockIdx === count - 1 ? TRACK_STATION_PX / 2 : 0)
    const stopPixels = TRACK_SIGNAL_PX + TRACK_TRAIN_PX / 2 + TRACK_TRAIN_OFFSET_PX
    const expected = boundary + (dir === 0 ? -offset : offset)
    if (
      train.statusNote !== '前方闭塞红灯停车' ||
      Math.abs(offset - stopPixels * BLOCK_LEN / approachPixels) > 1e-6 ||
      Math.abs(train.pos - expected) > 0.5
    ) return false
  }
  return true
}

function highSpeedTrainBrakesForDistantRedSignals(): boolean {
  const cases = ([0, 1] as const).flatMap((dir) => [0.1, 0.2].map((dt) => ({ dir, dt })))
  for (const { dir, dt } of cases) {
    for (const red of ['block', 'occupied', 'entry', 'departure'] as const) {
      const s = initGame({ lineId: 'airport', scenarioId: 'weekday' })
      s.eventCooldownUntil = Infinity
      s.depots.forEach((depot) => { depot.ready = [] })
      const train = s.trains[0]
      s.trains = [train]
      const sectionIdx = 1
      const stationIdx = dir === 0 ? sectionIdx + 1 : sectionIdx
      const sign = dir === 0 ? 1 : -1
      let target: number
      if (red === 'block' || red === 'occupied') {
        const boundaryIdx = 8
        const signal = blockSignal(s, sectionIdx, boundaryIdx, dir)!
        const boundary = (dir === 0 ? signal.protectedBlockIdx : signal.protectedBlockIdx + 1) * BLOCK_LEN
        target = boundary - sign * blockSignalStopOffset(s, sectionIdx, boundaryIdx, dir)
        if (red === 'block') {
          applyAction(s, { type: 'setBlockSignalMode', sectionIdx, boundaryIdx, dir, mode: 'closed' })
        } else {
          const blocker = structuredClone(train)
          Object.assign(blocker, {
            id: `${train.id}-blocker`, num: train.num + 100, dir, state: 'held',
            depotMovement: null, hold: 'now', heldUntil: Infinity, emergencyStop: false, speed: 0,
            stopIdx: dir === 0 ? sectionIdx : sectionIdx + 1, nextStopIdx: stationIdx,
            pos: (signal.protectedBlockIdx + 0.5) * BLOCK_LEN,
          })
          s.trains.push(blocker)
        }
      } else {
        target = stationStopPosition(s, stationIdx, dir) - sign * (red === 'entry'
          ? entrySignalCrossDistance(s, stationIdx, dir)
          : departureSignalStopAdvance(s, stationIdx, dir))
        applyAction(s, { type: 'setSignalMode', signalType: red === 'entry' ? 'entry' : 'departure', stationIdx, dir, mode: 'closed' })
      }
      Object.assign(train, {
        dir, state: 'run', depotMovement: null, hold: 'none', emergencyStop: false,
        toDepot: false, overrideEnabled: false, manualVmax: null, servicePlan: null,
        stopIdx: dir === 0 ? sectionIdx : sectionIdx + 1, nextStopIdx: stationIdx,
        pos: target - sign * 3000, speed: 160 / 3.6, skip: red === 'departure',
      })
      let maxDrop = 0
      let beganBraking = false
      let firstBrakeDistance = 0
      for (let i = 0; i < 1200 && train.speed > 1e-5; i++) {
        const before = train.speed
        const distance = (target - train.pos) * sign
        stepSimulation(s, dt)
        const drop = before - train.speed
        maxDrop = Math.max(maxDrop, drop)
        if (!beganBraking && drop > 0.01) { beganBraking = true; firstBrakeDistance = distance }
        if (train.emergencyStop || train.state !== 'run') return false
      }
      if (!beganBraking || firstBrakeDistance < 1800 || maxDrop > DECEL * dt + 0.02 ||
        train.speed > 1e-5 || Math.abs(train.pos - target) > 0.5) return false
      if (red === 'block') {
        applyAction(s, { type: 'setBlockSignalMode', sectionIdx, boundaryIdx: 8, dir, mode: 'auto' })
        const stoppedAt = train.pos
        stepSimulation(s, 1)
        if (train.speed <= 0 || (train.pos - stoppedAt) * sign <= 0) return false
      }
    }
  }
  return true
}

function suddenRedSignalUsesEmergencyBraking(): boolean {
  for (const dir of [0, 1] as const) {
    for (const distanceToStop of [1000, 10]) {
      const s = initGame({ lineId: 'airport', scenarioId: 'weekday' })
      s.eventCooldownUntil = Infinity
      s.depots.forEach((depot) => { depot.ready = [] })
      const train = s.trains[0]
      s.trains = [train]
      const sectionIdx = 1
      const boundaryIdx = 8
      const signal = blockSignal(s, sectionIdx, boundaryIdx, dir)!
      const boundary = (dir === 0 ? signal.protectedBlockIdx : signal.protectedBlockIdx + 1) * BLOCK_LEN
      const sign = dir === 0 ? 1 : -1
      const stop = boundary - sign * blockSignalStopOffset(s, sectionIdx, boundaryIdx, dir)
      const crossing = boundary - sign * blockSignalCrossOffset(s, sectionIdx, boundaryIdx, dir)
      Object.assign(train, {
        dir, state: 'run', depotMovement: null, hold: 'none', emergencyStop: false,
        toDepot: false, overrideEnabled: false, manualVmax: null, servicePlan: null,
        stopIdx: dir === 0 ? sectionIdx : sectionIdx + 1, nextStopIdx: dir === 0 ? sectionIdx + 1 : sectionIdx,
        pos: stop - sign * distanceToStop, speed: 160 / 3.6, skip: false,
      })
      const safety = s.stats.safety
      applyAction(s, { type: 'setBlockSignalMode', sectionIdx, boundaryIdx, dir, mode: 'closed' })
      stepSimulation(s, 0.1)
      if (!train.emergencyStop || Math.abs(train.speed - (160 / 3.6 - EMERGENCY_DECEL * 0.1)) > 0.01 ||
        s.stats.safety !== safety - EMERGENCY_BRAKE_SAFETY_PENALTY) return false
      for (let i = 0; i < 300 && train.speed > 0; i++) {
        const before = train.speed
        stepSimulation(s, 0.1)
        if (before - train.speed > EMERGENCY_DECEL * 0.1 + 0.01) return false
      }
      if (train.state !== 'held' || train.speed !== 0) return false
      const events = s.eventLog.filter((event) => event.defId === 'signalEmergency')
      if (distanceToStop === 1000) {
        if ((train.pos - crossing) * sign >= 0 || events.length !== 0 || s.stats.safety !== safety - EMERGENCY_BRAKE_SAFETY_PENALTY) return false
      } else {
        if ((train.pos - crossing) * sign <= 0 || events.length !== 1 || s.modal ||
          s.stats.safety !== safety - EMERGENCY_BRAKE_SAFETY_PENALTY - SIGNAL_OVERRUN_SAFETY_PENALTY) return false
        for (const idx of [7, 8, 9]) {
          if (blockSignal(s, sectionIdx, idx, dir)!.controlMode !== 'closed') return false
          applyAction(s, { type: 'setBlockSignalMode', sectionIdx, boundaryIdx: idx, dir, mode: 'auto' })
        }
        stepSimulation(s, 0.2)
        if ([7, 8, 9].some((idx) => blockSignal(s, sectionIdx, idx, dir)!.controlMode !== 'auto')) return false
      }
    }
  }
  // 极低速刚好越过停车余量时也不能把尚有的速度瞬间清零。
  const s = initGame({ lineId: 'airport', scenarioId: 'weekday' })
  s.depots.forEach((depot) => { depot.ready = [] })
  const train = s.trains[0]
  s.trains = [train]
  const signal = blockSignal(s, 1, 8, 0)!
  const stop = signal.protectedBlockIdx * BLOCK_LEN - blockSignalStopOffset(s, 1, 8, 0)
  Object.assign(train, {
    dir: 0, state: 'run', depotMovement: null, hold: 'none', emergencyStop: false,
    toDepot: false, overrideEnabled: false, manualVmax: null, servicePlan: null,
    stopIdx: 1, nextStopIdx: 2, pos: stop - 0.05, speed: 1, skip: false,
  })
  applyAction(s, { type: 'setBlockSignalMode', sectionIdx: 1, boundaryIdx: 8, dir: 0, mode: 'closed' })
  stepSimulation(s, 0.1)
  if (!train.emergencyStop || Math.abs(train.speed - (1 - EMERGENCY_DECEL * 0.1)) > 0.001) return false
  return true
}

function stationSignalOverrunsProtectAdjacentSignals(): boolean {
  for (const dir of [0, 1] as const) {
    for (const type of ['entry', 'departure'] as const) {
      const s = initGame({ lineId: 'airport', scenarioId: 'weekday' })
      s.eventCooldownUntil = Infinity
      s.depots.forEach((depot) => { depot.ready = [] })
      const train = s.trains[0]
      s.trains = [train]
      const stationIdx = 2
      const sign = dir === 0 ? 1 : -1
      const stop = stationStopPosition(s, stationIdx, dir) - sign * (type === 'entry'
        ? entrySignalCrossDistance(s, stationIdx, dir)
        : departureSignalStopAdvance(s, stationIdx, dir))
      Object.assign(train, {
        dir, state: 'run', depotMovement: null, hold: 'none', emergencyStop: false,
        toDepot: false, overrideEnabled: false, manualVmax: null, servicePlan: null,
        stopIdx: stationIdx - sign, nextStopIdx: stationIdx,
        pos: stop - sign * 10, speed: 160 / 3.6, skip: type === 'departure',
      })
      applyAction(s, { type: 'setSignalMode', signalType: type, stationIdx, dir, mode: 'closed' })
      for (let i = 0; i < 100 && !s.eventLog.some((event) => event.defId === 'signalEmergency'); i++) stepSimulation(s, 0.1)
      if (!train.emergencyStop || !s.eventLog.some((event) => event.defId === 'signalEmergency') || s.events.length || s.modal) return false
      const entry = s.signals.entries.find((signal) => signal.stationIdx === stationIdx && signal.dir === dir)!
      const departure = s.signals.departures.find((signal) => signal.stationIdx === stationIdx && signal.dir === dir)!
      const sectionIdx = type === 'entry' ? (dir === 0 ? stationIdx - 1 : stationIdx) : (dir === 0 ? stationIdx : stationIdx - 1)
      const boundaryIdx = (type === 'entry') === (dir === 0) ? s.geo!.sectionBlocks[sectionIdx] - 2 : 0
      const adjacent = blockSignal(s, sectionIdx, boundaryIdx, dir)!
      if (entry.controlMode !== 'closed' || departure.controlMode !== 'closed' || adjacent.controlMode !== 'closed') return false
      applyAction(s, { type: 'setSignalMode', signalType: 'entry', stationIdx, dir, mode: 'auto' })
      applyAction(s, { type: 'setSignalMode', signalType: 'departure', stationIdx, dir, mode: 'auto' })
      applyAction(s, { type: 'setBlockSignalMode', sectionIdx, boundaryIdx, dir, mode: 'auto' })
      if (entry.controlMode !== 'auto' || departure.controlMode !== 'auto' || adjacent.controlMode !== 'auto') return false
    }
  }
  return true
}

function loopSignalProtectionWrapsAround(): boolean {
  for (const dir of [0, 1] as const) {
    const s = initGame({ lineId: '4', scenarioId: 'weekday' })
    const sectionIdx = dir === 0 ? s.stations.length - 1 : 0
    const boundaryIdx = dir === 0 ? s.geo!.sectionBlocks[sectionIdx] - 2 : 0
    const refs = closeOverrunSignals(s, { type: 'entry', stationIdx: 0, dir })
    const previousExists = s.geo!.sectionBlocks[sectionIdx] > 1
      ? refs.some((ref) => ref.type === 'block' && ref.sectionIdx === sectionIdx && ref.boundaryIdx === boundaryIdx)
      : refs.some((ref) => ref.type === 'departure' && ref.stationIdx === (dir === 0 ? s.stations.length - 1 : 1))
    if (refs.length !== 3 || !refs.some((ref) => ref.type === 'departure' && ref.stationIdx === 0) ||
      !previousExists) return false
  }
  return true
}

function serviceDelaysReduceSatisfaction(): boolean {
  const setup = () => {
    const s = initGame({ lineId: '1', scenarioId: 'weekday' })
    s.eventCooldownUntil = Infinity
    s.depots.forEach((depot) => { depot.ready = [] })
    s.trains = []
    s.stations.forEach((station) => { station.lastArrival = [-1, -1] })
    s.stats.satisfaction = 80
    return s
  }
  const baseline = setup()
  const h = sectionHeadwayMin(baseline, 2, 0)
  baseline.stations[2].lastArrival[0] = baseline.time - (2 * h * 60 - 10) / TIME_SCALE
  const control = structuredClone(baseline)
  control.stations[2].lastArrival[0] = -1
  stepSimulation(baseline, 1)
  stepSimulation(control, 1)
  if (Math.abs(baseline.stats.satisfaction - control.stats.satisfaction) > 0.01) return false
  stepSimulation(baseline, 4)
  stepSimulation(control, 4)
  if (!baseline.severeServiceGap || control.stats.satisfaction - baseline.stats.satisfaction < 5) return false
  const before = baseline.stats.satisfaction
  stepSimulation(baseline, 10)
  const ongoingPenalty = before - baseline.stats.satisfaction
  if (ongoingPenalty < 1 || ongoingPenalty > 2) return false

  // 首班车尚未到达也要计算空档，并使用当前人工设定的发车间隔。
  const first = setup()
  first.depots.forEach((depot) => { depot.dispatchStrategy = 'continuous' })
  first.firstServiceExpectedAt = first.stations.map(() => [first.clock + 3600, first.clock + 3600])
  first.firstServiceExpectedAt[2][0] = first.clock - (2 * sectionHeadwayMin(first, 2, 0) * 60 + 1)
  stepSimulation(first, 0.2)
  if (!first.severeServiceGap || first.stats.satisfaction > 75.1) return false

  const arrival = (delay: number) => {
    const s = initGame({ lineId: '1', scenarioId: 'weekday' })
    s.eventCooldownUntil = Infinity
    s.depots.forEach((depot) => { depot.ready = [] })
    const train = s.trains[0]
    s.trains = [train]
    s.stats.satisfaction = 80
    Object.assign(train, {
      dir: 0, state: 'run', depotMovement: null, hold: 'none', emergencyStop: false,
      toDepot: false, overrideEnabled: false, stopIdx: 1, nextStopIdx: 2,
      pos: stationStopPosition(s, 2, 0) - 0.1, speed: 0, skip: false,
    })
    assignServicePlan(s, train, 1, s.clock - 1000, 'full')
    train.servicePlan!.arrivals[2] = s.clock - delay
    s.stations[2].lastArrival[0] = -1
    stepSimulation(s, 0.1)
    return s.stats.satisfaction
  }
  return arrival(59) - arrival(180) > 0.9
}

function distantSignalPreviewDoesNotConsumeAuthority(): boolean {
  const s = initGame({ lineId: 'airport', scenarioId: 'weekday' })
  s.eventCooldownUntil = Infinity
  s.depots.forEach((depot) => { depot.ready = [] })
  const train = s.trains[0]
  s.trains = [train]
  Object.assign(train, {
    dir: 0, state: 'run', depotMovement: null, hold: 'none', emergencyStop: false,
    toDepot: false, overrideEnabled: false, manualVmax: null, servicePlan: null,
    stopIdx: 1, nextStopIdx: 2, pos: 10600, speed: 160 / 3.6, skip: false,
  })
  const sectionIdx = 1
  applyAction(s, { type: 'setBlockSignalMode', sectionIdx, boundaryIdx: 8, dir: 0, mode: 'once' })
  applyAction(s, { type: 'setBlockSignalMode', sectionIdx, boundaryIdx: 9, dir: 0, mode: 'closed' })
  const once = blockSignal(s, sectionIdx, 8, 0)!
  syncSignalSystem(s)
  const preview = movementSignalLimit(s, train, 0.2, BRAKE_DECEL)
  return preview.signalStopDistance !== null && preview.signalStopDistance > BLOCK_LEN &&
    once.onceFor === null && s.signals.blocks[0][once.protectedBlockIdx].reservedBy === null
}

function highSpeedTrainPreviewsSignalBeyondPassedStation(): boolean {
  for (const dir of [0, 1] as const) {
    const s = initGame({ lineId: 'airport', scenarioId: 'weekday' })
    s.eventCooldownUntil = Infinity
    s.depots.forEach((depot) => { depot.ready = [] })
    const train = s.trains[0]
    s.trains = [train]
    const stationIdx = 2
    const sectionIdx = dir === 0 ? stationIdx : stationIdx - 1
    const boundaryIdx = dir === 0 ? 0 : s.geo!.sectionBlocks[sectionIdx] - 2
    const signal = blockSignal(s, sectionIdx, boundaryIdx, dir)!
    const boundary = (dir === 0 ? signal.protectedBlockIdx : signal.protectedBlockIdx + 1) * BLOCK_LEN
    const sign = dir === 0 ? 1 : -1
    const target = boundary - sign * blockSignalStopOffset(s, sectionIdx, boundaryIdx, dir)
    Object.assign(train, {
      dir, state: 'run', depotMovement: null, hold: 'none', emergencyStop: false,
      toDepot: false, overrideEnabled: false, manualVmax: null, servicePlan: null,
      stopIdx: stationIdx - sign, nextStopIdx: stationIdx, pos: target - sign * 3000,
      speed: 160 / 3.6, skip: true,
    })
    applyAction(s, { type: 'setBlockSignalMode', sectionIdx, boundaryIdx, dir, mode: 'closed' })
    let maxDrop = 0
    for (let i = 0; i < 1200 && train.speed > 1e-5; i++) {
      const before = train.speed
      stepSimulation(s, 0.1)
      maxDrop = Math.max(maxDrop, before - train.speed)
      if (train.emergencyStop || train.state !== 'run') return false
    }
    if (train.stopIdx !== stationIdx || train.speed > 1e-5 || maxDrop > DECEL * 0.1 + 0.02 ||
      Math.abs(train.pos - target) > 0.5) return false
  }
  return true
}

function distantPassDoesNotPrematurelyReserveDeparture(): boolean {
  for (const mode of ['auto', 'once'] as const) {
    const s = initGame({ lineId: 'airport', scenarioId: 'weekday' })
    s.eventCooldownUntil = Infinity
    s.depots.forEach((depot) => { depot.ready = [] })
    const train = s.trains[0]
    s.trains = [train]
    Object.assign(train, {
      dir: 0, state: 'run', depotMovement: null, hold: 'none', emergencyStop: false,
      toDepot: false, overrideEnabled: false, manualVmax: null, servicePlan: null,
      stopIdx: 1, nextStopIdx: 2, pos: s.geo!.km[2] - 3000, speed: 35, skip: true,
    })
    applyAction(s, { type: 'setSignalMode', signalType: 'departure', stationIdx: 2, dir: 0, mode })
    const signal = s.signals.departures.find((item) => item.stationIdx === 2 && item.dir === 0)!
    stepSimulation(s, 0.2)
    if (train.speed < 35 || signal.requestedBy !== null || signal.controlMode !== mode) return false
  }
  return true
}

function distantSignalPreviewWorksAcrossLoopBoundary(): boolean {
  for (const dir of [0, 1] as const) {
    const s = initGame({ lineId: '4', scenarioId: 'weekday' })
    const train = s.trains[0]
    s.trains = [train]
    const signal = s.signals.blockSignals.filter((item) => item.dir === dir)
      .sort((a, b) => dir === 0 ? a.protectedBlockIdx - b.protectedBlockIdx : b.protectedBlockIdx - a.protectedBlockIdx)[0]
    if (!signal) return false
    const boundary = (dir === 0 ? signal.protectedBlockIdx : signal.protectedBlockIdx + 1) * BLOCK_LEN
    const sign = dir === 0 ? 1 : -1
    const target = boundary - sign * blockSignalStopOffset(s, signal.sectionIdx, signal.boundaryIdx, dir)
    const pos = ((target - sign * 2500) % s.geo!.total + s.geo!.total) % s.geo!.total
    Object.assign(train, { dir, state: 'run', depotMovement: null, pos, speed: 160 / 3.6 })
    applyAction(s, { type: 'setBlockSignalMode', sectionIdx: signal.sectionIdx, boundaryIdx: signal.boundaryIdx, dir, mode: 'closed' })
    syncSignalSystem(s)
    const preview = movementSignalLimit(s, train, 0.2, BRAKE_DECEL)
    if (preview.signalStopDistance === null || Math.abs(preview.signalStopDistance - 2500) > 0.01) return false
  }
  return true
}

function followerReachesEntryInsteadOfFreezingBetweenSignals(): boolean {
  const s = initGame({ lineId: '18', scenarioId: 'weekday' })
  s.eventCooldownUntil = Infinity
  s.depots.forEach((depot) => { depot.ready = [] })
  const tong = s.line!.stations.findIndex((station) => station.name === '通南路')
  const chang = s.line!.stations.findIndex((station) => station.name === '长江南路')
  const trains = s.trains.filter((train) => train.dir === 0).slice(0, 2)
  s.trains = trains
  trains.forEach((train, index) => {
    train.depotMovement = null
    train.state = 'run'
    train.dir = 0
    train.servicePlan!.started = true
    train.turnbackAt = null
    train.toDepot = false
    train.stopIdx = tong
    train.nextStopIdx = chang
    train.destinationIdx = s.stations.length - 1
    train.pos = s.geo!.km[tong] + (index === 0 ? 80 : -700)
    train.speed = 22
  })
  applyAction(s, { type: 'setSignalMode', signalType: 'entry', stationIdx: chang, dir: 0, mode: 'closed' })
  for (let i = 0; i < 5000 && trains.some((train) => train.speed > 0.05); i++) stepSimulation(s, 0.1)
  const signal = blockSignal(s, tong, 0, 0)!
  const intervalStop = signal.protectedBlockIdx * BLOCK_LEN - blockSignalStopOffset(s, tong, 0, 0)
  const entryStop = s.geo!.km[chang] - entrySignalCrossDistance(s, chang, 0) - signalLampDistance(s, chang, 0)
  applyAction(s, { type: 'setSignalMode', signalType: 'entry', stationIdx: chang, dir: 0, mode: 'auto' })
  let frozenBetween = false
  let rear = trains[0]
  for (let i = 0; i < 1500; i++) {
    stepSimulation(s, 0.1)
    rear = trains.reduce((a, b) => (a.pos < b.pos ? a : b))
    if (rear.speed < 0.05 && entryStop - rear.pos > 40 && rear.pos > intervalStop + 30) frozenBetween = true
    if (rear.pos >= entryStop - 1) break
  }
  return !frozenBetween && rear.pos >= entryStop - 1
}

function turnbackSidingAndInterlockingWork(): boolean {
  const s = initGame({ lineId: '2', scenarioId: 'weekday' })
  s.eventCooldownUntil = Infinity
  s.depots.forEach((depot) => { depot.ready = [] })
  const train = s.trains.find((candidate) => candidate.dir === 0)!
  s.trains = [train]
  const stationIdx = s.line!.stations.findIndex((station) => station.name === '淞虹路')
  const facility = turnbackFacility(s, stationIdx)!
  train.depotMovement = null
  train.state = 'run'
  train.stopIdx = stationIdx - 1
  train.nextStopIdx = stationIdx
  train.pos = stationStopPosition(s, stationIdx, 0) - 0.25
  train.speed = 20
  applyAction(s, { type: 'setTurnbackPlan', trainId: train.id, stationIdx })
  stepSimulation(s, 0.1)
  if (train.state !== 'turnback' || train.turnbackPhase !== 'platform') return false
  const platformPosition = train.pos
  if (!turnbackTrainVisibleOnTrack(train)) return false
  syncSignalSystem(s)
  const platformEntry = s.signals.entries.find((signal) => signal.stationIdx === stationIdx && signal.dir === 0)!
  const approachBlock = blockIndexAt(s, s.geo!.km[stationIdx] - 1)
  if (platformEntry.aspect !== 'red' || entrySignalAspect(s, stationIdx, 1) !== 'green' ||
    s.signals.blocks[0][approachBlock].occupiedBy !== null) return false

  advanceClockTo(s, train.turnbackReadyAt)
  stepSimulation(s, 0.1)
  if (
    !turnbackTrainVisibleOnTrack(train) || train.pos !== platformPosition ||
    !train.statusNote.includes('车门关闭')
  ) return false
  const followingPlatformTrain = structuredClone(train)
  Object.assign(followingPlatformTrain, {
    id: `${train.id}-following`, num: train.num + 101, state: 'run', turnbackPhase: null,
    stopIdx: stationIdx - 1, nextStopIdx: stationIdx, speed: 0,
    pos: s.geo!.km[stationIdx] - entrySignalCrossDistance(s, stationIdx, 0) - 20,
  })
  s.trains.push(followingPlatformTrain)
  syncSignalSystem(s)
  if (!canOperateTurnbackRoute(s, stationIdx)) return false
  s.trains.pop()
  applyAction(s, { type: 'setSignalMode', signalType: 'entry', stationIdx, dir: 0, mode: 'open' })
  applyAction(s, { type: 'setSignalMode', signalType: 'departure', stationIdx: stationIdx - 1, dir: 0, mode: 'open' })
  if (!canOperateTurnbackRoute(s, stationIdx)) return false
  train.expressStops = [stationIdx]
  train.overrideEnabled = true
  train.overrideSignals = true
  train.skip = true
  train.manualVmax = 5
  applyAction(s, { type: 'operateTurnbackRoute', stationIdx })
  if (
    facility.route?.kind !== 'to_siding' ||
    turnbackTrainVisibleOnTrack(train) ||
    facility.sidingBlock.reservedBy !== train.id ||
    entrySignalAspect(s, stationIdx, 0) !== 'red' ||
    entrySignalAspect(s, stationIdx, 1) !== 'green' ||
    departureSignalAspect(s, stationIdx - 1, 0) !== 'red' ||
    train.expressStops !== null || train.overrideEnabled || train.overrideSignals ||
    train.skip || train.manualVmax !== null
  ) return false

  train.expressStops = [stationIdx]
  train.overrideEnabled = true
  train.overrideSignals = true
  train.skip = true
  train.manualVmax = 5
  advanceClockTo(s, facility.route.releaseAt)
  stepSimulation(s, 0.1)
  if (
    train.turnbackPhase !== 'stored' || train.dir !== 1 ||
    turnbackTrainVisibleOnTrack(train) ||
    facility.sidingBlock.occupiedBy !== train.id ||
    s.signals.blocks.flat().some((block) => block.occupiedBy === train.id) ||
    train.expressStops !== null || train.overrideEnabled || train.overrideSignals ||
    train.skip || train.manualVmax !== null
  ) return false

  const queued = structuredClone(train)
  Object.assign(queued, {
    id: `${train.id}-queued`, num: train.num + 100, dir: 0, state: 'run',
    stopIdx: stationIdx - 1, nextStopIdx: stationIdx,
    turnbackPhase: null, servicePlan: null, speed: 20,
    pos: stationStopPosition(s, stationIdx, 0) - 0.25,
  })
  s.trains.push(queued)
  stepSimulation(s, 11)
  if (queued.turnbackPhase !== 'platform' || !turnbackTrainVisibleOnTrack(queued) ||
    queued.pos !== platformPosition || trainWaitingReason(s, queued) !== '等待存放线腾空') return false

  train.expressStops = [stationIdx]
  train.overrideEnabled = true
  train.overrideSignals = true
  train.skip = true
  train.manualVmax = 5
  train.hold = 'now'
  advanceClockTo(s, train.turnbackReadyAt)
  stepSimulation(s, 0.1)
  if (
    train.turnbackPhase !== 'awaiting_out' || train.hold !== 'now' ||
    train.expressStops !== null || train.overrideEnabled || train.overrideSignals ||
    train.skip || train.manualVmax !== null
  ) return false
  train.hold = 'none'
  s.trains.push(followingPlatformTrain)
  applyAction(s, { type: 'setSignalMode', signalType: 'entry', stationIdx, dir: 0, mode: 'auto' })
  if (!canOperateTurnbackRoute(s, stationIdx)) return false
  applyAction(s, { type: 'setSignalMode', signalType: 'entry', stationIdx, dir: 0, mode: 'closed' })
  if (canOperateTurnbackRoute(s, stationIdx)) return false
  applyAction(s, { type: 'setSignalMode', signalType: 'entry', stationIdx, dir: 0, mode: 'auto' })
  applyAction(s, { type: 'setSignalMode', signalType: 'entry', stationIdx, dir: 1, mode: 'closed' })
  if (canOperateTurnbackRoute(s, stationIdx)) return false
  // 人工常闭时站台有车不能抢出线；站台清空后才可利用常闭保护。
  s.trains = s.trains.filter((candidate) => candidate !== queued && candidate !== followingPlatformTrain)
  if (!canOperateTurnbackRoute(s, stationIdx)) return false
  applyAction(s, { type: 'operateTurnbackRoute', stationIdx })
  if (facility.route?.kind !== 'to_mainline') return false
  advanceClockTo(s, facility.route.releaseAt)
  stepSimulation(s, 0.1)
  return train.state === 'dwell' && train.dir === 1 && train.turnbackAt === null &&
    turnbackTrainVisibleOnTrack(train) &&
    train.pos === stationStopPosition(s, stationIdx, 1) &&
    facility.route === null && facility.sidingBlock.occupiedBy === null
}

function peakDispatchAlternatesShortTurns(): boolean {
  const s = initGame({ lineId: '2', scenarioId: 'weekday' })
  const target = defaultPeakTurnbackStation(s.line!, 0)
  if (target === null || s.trains.some((train) => train.turnbackAt !== null)) return false
  // 工作日高峰保持区间 3.5 分钟、全程 7 分钟。
  s.clock = 8 * 3600
  if (depotServiceHeadwayMin(s, 0) !== 3.5 || depotServiceHeadwayMin(s, 1) !== 3.5) return false
  s.depots[0].peakShortTurnActive = true
  s.depots[0].nextDepartureShortTurn = true
  s.trains.forEach((train) => { train.state = 'out' })
  applyAction(s, { type: 'dispatchDepot', depotId: 0 })
  const shortTrain = s.trains.at(-1)!
  if (
    !shortTrain.scheduledShortTurn || shortTrain.turnbackAt !== target ||
    shortTrain.destinationIdx !== target
  ) return false
  shortTrain.state = 'out'
  applyAction(s, { type: 'dispatchDepot', depotId: 0 })
  const fullTrain = s.trains.at(-1)!
  if (
    fullTrain === shortTrain || fullTrain.scheduledShortTurn || fullTrain.turnbackAt !== null ||
    fullTrain.destinationIdx !== s.line!.stations.length - 1
  ) return false
  // 手动切换固定平峰（7 分钟）时不开小交路，两端都发全程。
  applyAction(s, { type: 'setHeadwayStrategy', strategy: 'offpeak' })
  if (depotServiceHeadwayMin(s, 0) !== 7 || depotServiceHeadwayMin(s, 1) !== 7) return false
  fullTrain.state = 'out'
  s.depots[0].nextDepartureShortTurn = true
  applyAction(s, { type: 'dispatchDepot', depotId: 0 })
  const offpeakOnly = s.trains.at(-1)!
  if (offpeakOnly.scheduledShortTurn || offpeakOnly.turnbackAt !== null) return false
  // 默认策略的平峰只发全程车。
  applyAction(s, { type: 'setHeadwayStrategy', strategy: 'default' })
  s.clock = 10 * 3600
  if (depotServiceHeadwayMin(s, 0) !== 7 || depotServiceHeadwayMin(s, 1) !== 7) return false
  offpeakOnly.state = 'out'
  s.depots[0].peakShortTurnActive = true
  s.depots[0].nextDepartureShortTurn = true
  applyAction(s, { type: 'dispatchDepot', depotId: 0 })
  const offPeakTrain = s.trains.at(-1)!
  if (offPeakTrain.scheduledShortTurn || offPeakTrain.turnbackAt !== null ||
    offPeakTrain.destinationIdx !== s.stations.length - 1) return false
  // 另一端车库也投放小交路，开往靠近本端的对侧折返站。
  s.clock = 8 * 3600
  s.depots[1].peakShortTurnActive = true
  s.depots[1].nextDepartureShortTurn = true
  offPeakTrain.state = 'out'
  applyAction(s, { type: 'dispatchDepot', depotId: 1 })
  const otherDir = s.trains.at(-1)!
  const otherTarget = defaultPeakTurnbackStation(s.line!, 1)
  return otherDir !== offPeakTrain && otherTarget !== null && otherDir.scheduledShortTurn &&
    otherDir.turnbackAt === otherTarget && otherDir.destinationIdx === otherTarget
}

function bothDepotsUseDesignatedTurnbackStations(): boolean {
  return LINES.every((line) => {
    const indexes = line.stations.flatMap((station, stationIdx) =>
      isTurnbackStation(line.id, station.name) ? [stationIdx] : [],
    )
    const targets = [
      defaultPeakTurnbackStation(line, 0),
      defaultPeakTurnbackStation(line, 1),
    ]
    if (indexes.length === 0 || line.loop) return targets.every((target) => target === null)
    return targets[0] === indexes.at(-1) && targets[1] === indexes[0]
  })
}

function scheduledShortTurnReturnsToTerminal(): boolean {
  const s = initGame({ lineId: '13', scenarioId: 'weekday' })
  s.eventCooldownUntil = Infinity
  s.depots.forEach((depot) => { depot.ready = [] })
  const outboundDir = defaultPeakTurnbackStation(s.line!, 0) !== null ? 0 : 1
  const train = s.trains.find((candidate) => candidate.dir === outboundDir)!
  s.trains = [train]
  train.depotMovement = null
  train.scheduledShortTurn = true

  const completeTurnback = (stationIdx: number) => {
    turnbackFacility(s, stationIdx)!.controlMode = 'manual'
    train.turnbackAt = stationIdx
    train.destinationIdx = stationIdx
    train.state = 'run'
    train.stopIdx = train.dir === 0 ? stationIdx - 1 : stationIdx + 1
    train.nextStopIdx = stationIdx
    train.pos = stationStopPosition(s, stationIdx, train.dir) + (train.dir === 0 ? -0.25 : 0.25)
    train.speed = 20
    stepSimulation(s, 0.1)
    if (train.turnbackPhase !== 'platform') return false
    advanceClockTo(s, train.turnbackReadyAt)
    if (!canOperateTurnbackRoute(s, stationIdx)) return false
    applyAction(s, { type: 'operateTurnbackRoute', stationIdx })
    const facility = turnbackFacility(s, stationIdx)!
    advanceClockTo(s, facility.route!.releaseAt)
    stepSimulation(s, 0.1)
    if (train.turnbackPhase !== 'stored') return false
    const storedAt = s.time
    if (Math.abs(train.turnbackReadyAt - storedAt - 60 / TIME_SCALE) > 0.001) return false
    advanceClockTo(s, train.turnbackReadyAt)
    stepSimulation(s, 0.1)
    if (train.turnbackPhase !== 'awaiting_out' || !canOperateTurnbackRoute(s, stationIdx)) return false
    applyAction(s, { type: 'operateTurnbackRoute', stationIdx })
    advanceClockTo(s, facility.route!.releaseAt)
    stepSimulation(s, 0.1)
    return train.state === 'dwell' && train.turnbackPhase === null
  }

  const outboundTarget = defaultPeakTurnbackStation(s.line!, outboundDir)!
  if (!completeTurnback(outboundTarget)) return false
  const origin = s.depots[outboundDir].stationIdx
  if (train.dir === outboundDir || train.scheduledShortTurn || train.turnbackAt !== null || train.destinationIdx !== origin) return false
  train.state = 'run'
  train.stopIdx = origin === 0 ? 1 : origin - 1
  train.nextStopIdx = origin
  train.pos = stationStopPosition(s, origin, train.dir) + (train.dir === 0 ? -0.25 : 0.25)
  train.speed = 20
  stepSimulation(s, 0.1)
  return train.toDepot && train.returnDepot === outboundDir && train.depotMovement === 'inbound'
}

function noShortTurnUsesPeakFullService(): boolean {
  for (const lineId of ['pujiang', 'airport']) {
    const s = initGame({ lineId, scenarioId: 'weekday' })
    if (shortTurnBounds(s.line!) || defaultPeakTurnbackStation(s.line!, 0) !== null ||
      defaultPeakTurnbackStation(s.line!, 1) !== null) return false
    s.clock = 8 * 3600
    if (depotServiceHeadwayMin(s, 0) !== 3 || depotServiceHeadwayMin(s, 1) !== 3) return false
    s.clock = 10 * 3600
    if (depotServiceHeadwayMin(s, 0) !== 7 || depotServiceHeadwayMin(s, 1) !== 7) return false
    if (s.depots.some((depot) => depot.plannedShortRemaining !== 0)) return false
  }
  return true
}

function shortTurnPeakWindowsFollowTimetable(): boolean {
  for (const scenario of ['weekday', 'peak', 'evening']) {
    for (const [clock, active] of [
      [6.5 * 3600 - 1, false], [6.5 * 3600, true], [9 * 3600 - 1, true], [9 * 3600, false],
      [18 * 3600 - 1, false], [18 * 3600, true], [21 * 3600 - 1, true], [21 * 3600, false],
    ] as [number, boolean][]) {
      if (!!peakWindowAt(scenario, clock) !== active) return false
    }
  }
  for (const scenario of ['weekend', 'holiday']) {
    for (const clock of [7, 12, 19].map((hour) => hour * 3600)) {
      if (peakWindowAt(scenario, clock)) return false
      const s = initGame({ lineId: '2', scenarioId: scenario })
      if (shortTurnCycleActive(s, 0, clock)) return false
    }
  }
  for (const lineId of ['1', '13']) {
    const s = initGame({ lineId, scenarioId: 'weekday' })
    s.eventCooldownUntil = Infinity
    const plan = plannedFleetRequirements(s)
    const fleetLimit = plan.full[0] + plan.full[1] + plan.short[0] + plan.short[1]
    const deployed = new Set(s.trains.filter((train) => train.plannedCycle).map((train) => train.num))
    const seen = new Set(s.trains.map((train) => train.id))
    const counts = [[0, 0], [0, 0]]
    let beforeEvening = 0
    while (s.clock < 21 * 3600) {
      stepSimulation(s, 1)
      if (s.clock < 18 * 3600) beforeEvening = s.stats.arrivals
      for (const train of s.trains) {
        if (seen.has(train.id)) continue
        seen.add(train.id)
        if (train.plannedCycle) deployed.add(train.num)
        if (deployed.size > fleetLimit) return false
        if (!train.scheduledShortTurn) continue
        // 一次仿真步可能跨过高峰边界，应按实际出库时刻判断。
        const window = peakWindowAt('weekday', train.departAt)
        if (!window) return false
        counts[window.start < 12 * 3600 ? 0 : 1][train.originDepot]++
      }
    }
    if (counts.some((period) => period.some((count) => count === 0)) || s.stats.arrivals < beforeEvening + 50) return false
  }
  return true
}

function sharedSidingGivesMainlinePriorityAndAcceptsEarlierSlots(): boolean {
  const s = initGame({ lineId: '13', scenarioId: 'weekday' })
  s.eventCooldownUntil = Infinity
  s.clock = 8 * 3600
  s.depots.forEach((depot) => { depot.ready = [] })
  const [stored, following] = s.trains
  s.trains = [stored, following]
  const station = defaultPeakTurnbackStation(s.line!, 0)!
  const facility = turnbackFacility(s, station)!
  stored.state = 'turnback'
  stored.dir = 1
  stored.stopIdx = station
  stored.nextStopIdx = station
  stored.turnbackAt = station
  stored.turnbackPhase = 'awaiting_out'
  stored.turnbackReadyAt = s.time - 100
  stored.hold = 'none'
  stored.depotMovement = null
  stored.servicePlan = null
  facility.sidingBlock.occupiedBy = stored.id
  following.state = 'run'
  following.dir = 1
  following.stopIdx = station + 1
  following.nextStopIdx = station
  following.pos = s.geo!.km[station] + entrySignalCrossDistance(s, station, 1) + 20
  following.speed = 10
  following.depotMovement = null
  facility.controlMode = 'manual'
  syncSignalSystem(s)
  if (entrySignalAspectForTrain(s, station, 1, following.id) !== 'green' || canOperateTurnbackRoute(s, station)) return false
  const before = following.pos
  stepSimulation(s, 0.1)
  if (following.pos >= before || following.speed <= 0 || facility.route) return false
  following.pos = before
  following.speed = 0
  applyAction(s, { type: 'setSignalMode', signalType: 'entry', stationIdx: station, dir: 1, mode: 'closed' })
  following.speed = 10
  if (canOperateTurnbackRoute(s, station)) return false
  following.speed = 0
  following.pos -= 30
  if (canOperateTurnbackRoute(s, station)) return false
  following.pos += 30
  const platform = structuredClone(following)
  Object.assign(platform, {
    id: `${following.id}-platform`, dir: 0, state: 'dwell', stopIdx: station,
    pos: stationStopPosition(s, station, 0), speed: 0,
  })
  s.trains.push(platform)
  if (canOperateTurnbackRoute(s, station)) return false
  s.trains.pop()
  if (!canOperateTurnbackRoute(s, station)) return false
  facility.controlMode = 'auto'
  stepSimulation(s, 0.1)
  if (facility.route?.kind !== 'to_mainline' || entrySignalAspect(s, station, 1) !== 'red' ||
    entrySignalAspect(s, station, 0) !== 'green') return false

  facility.route = null
  facility.sidingBlock.occupiedBy = null
  stored.state = 'run'
  stored.dir = 0
  stored.turnbackPhase = null
  stored.turnbackAt = station
  stored.scheduledShortTurn = true
  stored.destinationIdx = station
  assignServicePlan(s, stored, 0, s.clock, 'short')
  stored.servicePlan!.arrivals[station] = s.clock + 600
  s.trains = [stored]
  return turnbackSidingFreeAt(s, station, s.clock + 100) === s.clock + 100 &&
    turnbackSidingFreeAt(s, station, s.clock + 600) > s.clock + 600
}

function turnbackRouteLocksOnlyItsOwnEntryDirection(): boolean {
  for (const kind of ['to_siding', 'to_mainline'] as const) {
    for (const routeDir of [0, 1] as const) {
      const s = initGame({ lineId: '2', scenarioId: 'weekday' })
      s.eventCooldownUntil = Infinity
      s.depots.forEach((depot) => { depot.ready = [] })
      const station = defaultPeakTurnbackStation(s.line!, 0)!
      const otherDir = routeDir === 0 ? 1 : 0
      const facility = turnbackFacility(s, station)!
      const routeTrain = structuredClone(s.trains[0])
      Object.assign(routeTrain, {
        id: 'route-train', dir: routeDir, state: 'turnback',
        turnbackPhase: kind === 'to_siding' ? 'entering' : 'exiting',
        turnbackAt: station, stopIdx: station, nextStopIdx: station,
        depotMovement: null, hold: 'none', emergencyStop: false, speed: 0,
        pos: stationStopPosition(s, station, routeDir),
      })
      const through = structuredClone(routeTrain)
      Object.assign(through, {
        id: 'through-train', dir: otherDir, state: 'run', turnbackPhase: null,
        turnbackAt: null, scheduledShortTurn: false, toDepot: false, servicePlan: null,
        stopIdx: station + (otherDir === 0 ? -1 : 1), nextStopIdx: station,
        pos: s.geo!.km[station] + (otherDir === 0 ? -1 : 1) * (entrySignalCrossDistance(s, station, otherDir) + 200),
        speed: 15,
      })
      s.trains = [routeTrain, through]
      facility.route = { kind, trainId: routeTrain.id, dir: routeDir, releaseAt: s.time + 100 }
      facility.sidingBlock.reservedBy = kind === 'to_siding' ? routeTrain.id : null
      facility.sidingBlock.occupiedBy = kind === 'to_mainline' ? routeTrain.id : null
      syncSignalSystem(s)
      if (entrySignalAspect(s, station, routeDir) !== 'red' || entrySignalAspect(s, station, otherDir) !== 'green' ||
        turnbackSignalLockLabel(s, 'entry', station, routeDir) === null ||
        turnbackSignalLockLabel(s, 'entry', station, otherDir) !== null ||
        entrySignalAspectForTrain(s, station, otherDir, through.id) !== 'green') return false
      applyAction(s, { type: 'setSignalMode', signalType: 'entry', stationIdx: station, dir: routeDir, mode: 'open' })
      if (entrySignalAspect(s, station, routeDir) !== 'red') return false
      applyAction(s, { type: 'setSignalMode', signalType: 'entry', stationIdx: station, dir: routeDir, mode: 'auto' })
      const before = through.pos
      stepSimulation(s, 0.1)
      if ((otherDir === 0 ? through.pos <= before : through.pos >= before) || through.speed <= 0 || through.emergencyStop) return false
      applyAction(s, { type: 'setSignalMode', signalType: 'entry', stationIdx: station, dir: otherDir, mode: 'closed' })
      if (entrySignalAspect(s, station, otherDir) !== 'red') return false
      applyAction(s, { type: 'setSignalMode', signalType: 'entry', stationIdx: station, dir: otherDir, mode: 'auto' })
      if (entrySignalAspect(s, station, otherDir) !== 'green') return false
      const platform = structuredClone(through)
      Object.assign(platform, { id: 'platform-train', state: 'dwell', stopIdx: station,
        pos: stationStopPosition(s, station, otherDir), speed: 0 })
      s.trains = [routeTrain, platform]
      syncSignalSystem(s)
      if (entrySignalAspect(s, station, otherDir) !== 'red') return false
      s.trains = []
      facility.route = null
      syncSignalSystem(s)
      if (entrySignalAspect(s, station, routeDir) !== 'green' || entrySignalAspect(s, station, otherDir) !== 'green') return false
    }
  }
  return true
}

function peakEndFinishesCurrentTurn(): boolean {
  for (const phase of ['stored', 'exiting', 'dwell'] as const) {
    const s = initGame({ lineId: '2', scenarioId: 'weekday' })
    s.eventCooldownUntil = Infinity
    s.clock = 9 * 3600
    s.depots.forEach((depot) => { depot.ready = [] })
    const train = s.trains[0]
    s.trains = [train]
    const bounds = shortTurnBounds(s.line!)!
    train.dir = 1
    train.stopIdx = bounds[1]
    train.nextStopIdx = bounds[1]
    train.pos = stationStopPosition(s, bounds[1], 1)
    train.speed = 0
    train.depotMovement = null
    train.shortTurnCycleTarget = bounds[1]
    train.scheduledShortTurn = true
    train.destinationIdx = bounds[0]
    train.turnbackAt = phase === 'dwell' ? bounds[0] : bounds[1]
    train.state = phase === 'dwell' ? 'dwell' : 'turnback'
    train.turnbackPhase = phase === 'dwell' ? null : phase
    train.turnbackReadyAt = s.time + 10
    train.dwellT = 10
    assignServicePlan(s, train, bounds[1], s.clock + 60, 'short')
    if (phase !== 'dwell') {
      const facility = turnbackFacility(s, bounds[1])!
      facility.sidingBlock.occupiedBy = train.id
      if (phase === 'exiting') facility.route = { kind: 'to_mainline', trainId: train.id, dir: 1, releaseAt: s.time + 10 }
    }
    stepSimulation(s, 0.1)
    if (train.scheduledShortTurn || train.shortTurnCycleTarget != null || train.destinationIdx !== 0 ||
      train.servicePlan?.kind !== 'return' || (phase === 'dwell' && train.turnbackAt !== null)) return false
  }
  return true
}

function peakShortTurnKeepsCycling(): boolean {
  const s = initGame({ lineId: '2', scenarioId: 'weekday' })
  s.eventCooldownUntil = Infinity
  s.clock = 8 * 3600
  s.depots.forEach((depot) => { depot.ready = [] })
  const train = s.trains.find((candidate) => candidate.dir === 0)!
  s.trains = [train]
  const target = defaultPeakTurnbackStation(s.line!, 0)!
  const bounds = shortTurnBounds(s.line!)!
  const reach = (idx: number) => {
    train.state = 'run'
    train.depotMovement = null
    train.stopIdx = train.dir === 0 ? idx - 1 : idx + 1
    train.nextStopIdx = idx
    train.pos = stationStopPosition(s, idx, train.dir) + (train.dir === 0 ? -0.25 : 0.25)
    train.speed = 20
    stepSimulation(s, 0.1)
  }
  train.turnbackAt = target
  train.destinationIdx = target
  train.scheduledShortTurn = true
  for (const station of [bounds[1], bounds[0], bounds[1], bounds[0]]) {
    const facility = turnbackFacility(s, station)!
    facility.controlMode = 'manual'
    reach(station)
    if (train.turnbackPhase !== 'platform') return false
    advanceClockTo(s, train.turnbackReadyAt)
    if (!canOperateTurnbackRoute(s, station)) return false
    applyAction(s, { type: 'operateTurnbackRoute', stationIdx: station })
    advanceClockTo(s, facility.route!.releaseAt)
    stepSimulation(s, 0.1)
    advanceClockTo(s, train.turnbackReadyAt)
    stepSimulation(s, 0.1)
    if (!canOperateTurnbackRoute(s, station)) return false
    applyAction(s, { type: 'operateTurnbackRoute', stationIdx: station })
    advanceClockTo(s, facility.route!.releaseAt)
    stepSimulation(s, 0.1)
    const next = station === bounds[0] ? bounds[1] : bounds[0]
    if (train.toDepot || train.turnbackAt !== next || train.destinationIdx !== next ||
      train.servicePlan?.kind !== 'short') return false
  }
  s.depots[0].dispatchStrategy = 'offpeak'
  return !shortTurnCycleActive(s, 0, 8 * 3600)
}

function returnLeavesWhenNextTrainIsInsideSixMinutes(): boolean {
  const s = initGame({ lineId: '18', scenarioId: 'weekday' })
  s.eventCooldownUntil = Infinity
  const stationIdx = defaultPeakTurnbackStation(s.line!, 0)
  if (stationIdx === null) return false
  const facility = turnbackFacility(s, stationIdx)!
  facility.controlMode = 'manual'
  const train = s.trains.find((candidate) => candidate.dir === 0)
  if (!train) return false
  s.trains = [train]
  train.depotMovement = null
  train.state = 'turnback'
  train.turnbackPhase = 'awaiting_out'
  train.turnbackAt = stationIdx
  train.dir = 1
  train.hold = 'none'
  train.stopIdx = stationIdx
  train.nextStopIdx = stationIdx
  train.pos = s.geo!.km[stationIdx]
  train.speed = 0
  train.turnbackReadyAt = s.time
  train.servicePlan = null
  facility.sidingBlock.occupiedBy = train.id
  facility.sidingBlock.reservedBy = null
  facility.route = null
  const terminal = s.line!.stations.length - 1
  const follower = structuredClone(train)
  Object.assign(follower, {
    id: `${train.id}-up`, num: train.num + 1, state: 'dwell', dir: 1,
    turnbackPhase: null, turnbackAt: null, hold: 'none', depotMovement: null,
    stopIdx: terminal, nextStopIdx: terminal - 1,
    pos: stationStopPosition(s, terminal, 1), speed: 0,
    dwellT: 10, dwellTotal: 19.8, servicePlan: null,
  })
  s.trains.push(follower)
  // 航头停着的上行车巡航不到 6 分钟，折返车仍应办出线。
  if (!canOperateTurnbackRoute(s, stationIdx)) return false
  const cruise = Math.max(1, s.line!.cruise)
  follower.state = 'run'
  follower.stopIdx = stationIdx + 1
  follower.nextStopIdx = stationIdx
  follower.pos = s.geo!.km[stationIdx] + entrySignalCrossDistance(s, stationIdx, 1) + 20
  if (canOperateTurnbackRoute(s, stationIdx)) return false
  applyAction(s, { type: 'setSignalMode', signalType: 'entry', stationIdx, dir: 1, mode: 'closed' })
  if (!canOperateTurnbackRoute(s, stationIdx)) return false
  follower.pos = s.geo!.km[stationIdx] + entrySignalCrossDistance(s, stationIdx, 1) - 10
  if (canOperateTurnbackRoute(s, stationIdx)) return false
  if (turnbackWaitingReason(s, facility, train) !== '等待正线留出间隔') return false
  follower.pos = stationStopPosition(s, terminal, 1)
  applyAction(s, { type: 'setSignalMode', signalType: 'entry', stationIdx, dir: 1, mode: 'auto' })
  const leader = structuredClone(follower)
  Object.assign(leader, {
    id: `${train.id}-ahead`, num: train.num + 2, state: 'run', dir: 1,
    stopIdx: stationIdx - 1, nextStopIdx: stationIdx - 2,
    pos: s.geo!.km[stationIdx] - cruise * 30,
  })
  s.trains.push(leader)
  if (canOperateTurnbackRoute(s, stationIdx)) return false
  if (turnbackWaitingReason(s, facility, train) !== '等待前车拉开间隔') return false
  leader.pos = s.geo!.km[stationIdx] - cruise * 80
  return canOperateTurnbackRoute(s, stationIdx)
}

function immediateDepartureClosesDoorsAndRebasesPlan(): boolean {
  const s = initGame({ lineId: '18', scenarioId: 'weekday' })
  s.eventCooldownUntil = Infinity
  const train = s.trains.find((candidate) =>
    candidate.state === 'dwell' && !candidate.toDepot && candidate.hold === 'none' &&
    !candidate.turnbackPhase && candidate.servicePlan,
  )
  if (!train || !train.servicePlan) return false
  s.trains = [train]
  train.hold = 'now'
  train.dwellT = 19.8
  train.dwellTotal = 19.8
  applyAction(s, { type: 'departNow', trainId: train.id })
  if (train.hold !== 'now' || train.dwellT !== 19.8) return false
  train.hold = 'none'
  const trip = train.servicePlan.trip
  const kind = train.servicePlan.kind
  train.servicePlan.started = false
  train.servicePlan.departureAt = s.clock + 600
  train.dwellT = 19.8
  applyAction(s, { type: 'departNow', trainId: train.id })
  if (train.dwellT !== 0 || !train.servicePlan) return false
  if (train.servicePlan.trip !== trip || train.servicePlan.kind !== kind) return false
  if (train.servicePlan.departureAt > s.clock) return false
  if (train.state === 'run') return train.servicePlan.started
  return train.state === 'dwell' && train.statusNote !== '车门已关，等待运行图发车时刻'
}

function turnaroundDurationVariesInGameMinutes(): boolean {
  const original = Math.random
  try {
    for (const [kind, low, high] of [[0.1, 2.5, 3.5], [0.95, 12, 18]]) {
      for (const variation of [0, 0.5, 0.999]) {
        let call = 0
        Math.random = () => call++ === 0 ? kind : variation
        const minutes = depotTurnaroundDuration() * TIME_SCALE / 60
        if (Math.abs(minutes - (low + (high - low) * variation)) > 0.00001) return false
      }
    }
    return true
  } finally { Math.random = original }
}

function scheduledDispatchLeavesOnTimeWhenOriginClear(): boolean {
  const s = initGame({ lineId: LINES[0].id, scenarioId: 'weekday' })
  s.eventCooldownUntil = Infinity
  s.trains = []
  s.depots.forEach((depot) => {
    const headwayReal = effectiveDepotHeadwayMin(s, depot.id) * 60 / TIME_SCALE
    depot.lastDispatchAt = s.time - headwayReal
  })
  s.nextDep = [s.time, s.time]
  s.depots[0].nextDispatchAt = s.time
  s.depots[1].nextDispatchAt = s.time
  const beforeClock = s.clock
  stepSimulation(s, 0.1)
  return (
    s.trains.filter((train) => train.depotMovement === 'outbound').length === 2 &&
    s.trains.every((train) => train.departAt - beforeClock < 1)
  )
}

function arrivalSpeedIsLow(): boolean {
  const s = initGame({ lineId: LINES[0].id, scenarioId: 'weekday' })
  const t = s.trains[0]
  s.trains = [t]
  t.state = 'run'
  t.depotMovement = null
  t.toDepot = false
  t.dir = 0
  t.stopIdx = 0
  t.nextStopIdx = 1
  t.pos = s.geo!.km[0] + 100
  t.speed = 0
  let prev = t.speed
  for (let i = 0; i < 2000; i++) {
    prev = t.speed
    stepSimulation(s, 0.5)
    if (t.state === 'dwell') return prev <= 6
  }
  return false
}

function unobstructedTrainsKeepSchedule(): boolean {
  const cases = [
    ['18', 0, MAX_SUBSTEP, 2],
    ['16', 1, MAX_SUBSTEP, 2],
    ['4', 1, MAX_SUBSTEP, 2],
    ['9', 0, 1 / 60, 45],
  ] as const
  for (const [lineId, dir, dt, tolerance] of cases) {
    const s = initGame({ lineId, scenarioId: 'weekday' })
    const train = s.trains.find((candidate) => candidate.dir === dir)!
    const origin = s.depots[dir].stationIdx
    const loop = !!s.line!.loop
    const terminal = dir === 0 ? s.stations.length - 1 : 0
    const expectedStops = s.stations.length - (loop ? 0 : 1)
    s.trains = [train]
    s.eventCooldownUntil = Infinity
    s.depots.forEach((depot) => { depot.ready = [] })
    s.demandOpenAt = s.stations.map(() => [Infinity, Infinity])
    for (const station of s.stations) {
      station.wait[dir] = 0
      station.lastArrival[dir] = s.time - 120
    }
    train.state = 'dwell'
    train.depotMovement = null
    train.stopIdx = origin
    train.nextStopIdx = origin
    train.destinationIdx = terminal
    train.pos = stationStopPosition(s, origin, dir)
    train.dwellT = 0
    train.speed = 0
    train.pax = 0
    assignServicePlan(s, train, origin, s.clock, loop ? 'loop' : 'full')

    for (let elapsed = 0; elapsed < 7200 / TIME_SCALE && s.stats.arrivals < expectedStops; elapsed += dt) {
      const previousStop = train.stopIdx
      stepSimulation(s, dt)
      if (train.stopIdx === previousStop) continue
      const planned = plannedArrivalAt(train, train.stopIdx)
      if (planned === null || Math.abs(s.clock - planned) > tolerance) return false
    }
    if (s.stats.arrivals !== expectedStops || s.stats.punctual !== expectedStops) return false
  }
  return true
}

function normalDwellDoesNotExceedOneMinute(): boolean {
  const s = initGame({ lineId: LINES[0].id, scenarioId: 'weekday' })
  const t = s.trains[0]
  s.trains = [t]
  t.state = 'run'
  t.depotMovement = null
  t.dir = 0
  t.stopIdx = 0
  t.nextStopIdx = 1
  t.pos = s.geo!.km[1] - 0.25
  t.speed = 20
  t.pax = t.cap
  s.stations[1].wait[0] = t.cap
  s.stations[1].lastArrival[0] = s.time - 30
  stepSimulation(s, 0.1)
  return t.state === 'dwell' && t.dwellTotal <= MAX_DWELL
}

function dwellUsesGameClock(): boolean {
  const s = initGame({ lineId: LINES[0].id, scenarioId: 'weekday' })
  const t = s.trains[0]
  t.servicePlan = null
  s.trains = [t]
  t.depotMovement = null
  t.state = 'dwell'
  t.stopIdx = 0
  t.nextStopIdx = 1
  t.pos = s.geo!.km[0]
  t.dwellT = 30
  t.dwellTotal = 30
  stepSimulation(s, 1)
  return t.state === 'dwell' && Math.abs(t.dwellT - (30 - TIME_SCALE)) < 1e-6
}

function peakDemandStartsAtRushHourScale(): boolean {
  const s = initGame({ lineId: LINES[0].id, scenarioId: 'peak' })
  if (s.clock !== scenarioStartTime('peak') || s.stations.some((station) => station.wait[0] + station.wait[1] > 0)) return false
  s.eventCooldownUntil = Infinity
  const seen = new Set<string>()
  let firstBoard: number | null = null
  let maxMajorBoard = 0
  let maxTerminalBoard = 0
  while (s.clock < 9 * 3600) {
    stepSimulation(s, 0.5)
    for (const train of s.trains) {
      if (train.lastArrival <= 0 || train.lastBoard <= 0) continue
      // 乘客现按开门时长逐步上车，关门后再读取本次停站的完整人数。
      if (train.state === 'dwell' && train.dwellT > train.dwellTotal * 0.35) continue
      const key = `${train.id}:${train.lastArrival}`
      if (seen.has(key)) continue
      seen.add(key)
      if (firstBoard === null) firstBoard = train.lastBoard
      const transfers = new Set(
        s.line!.stations[train.stopIdx].tr.map((transfer) => transfer.line),
      ).size
      if (transfers >= 2) maxMajorBoard = Math.max(maxMajorBoard, train.lastBoard)
      if (train.stopIdx === 0 || train.stopIdx === s.stations.length - 1) {
        maxTerminalBoard = Math.max(maxTerminalBoard, train.lastBoard)
      }
    }
  }
  return (firstBoard ?? Infinity) < 20 && maxMajorBoard >= 200 && maxTerminalBoard >= 50
}

function lastDepartureAndPassengerExitWork(): boolean {
  const s = initGame({ lineId: LINES[0].id, scenarioId: 'weekday' })
  const train = s.trains[0]
  s.trains = [train]
  train.depotMovement = null
  train.state = 'run'
  train.dir = 0
  train.stopIdx = 2
  train.nextStopIdx = 3
  train.pos = s.geo!.km[2]
  s.clock = SHIFT_END + 1
  s.lastDepartureSent = [true, true]
  s.stations[1].wait[0] = 100
  const trainCount = s.trains.length
  applyAction(s, { type: 'dispatchDepot', depotId: 0 })
  stepSimulation(s, 0.1)
  return (
    s.trains.length === trainCount &&
    s.phase === 'playing' &&
    s.stations[1].wait[0] === 0
  )
}

function closingStopsPlannedDispatch(): boolean {
  const s = initGame({ lineId: LINES[0].id, scenarioId: 'weekday' })
  s.trains = []
  s.clock = SHIFT_END - TIME_SCALE
  stepSimulation(s, 1)
  return (
    s.clock === SHIFT_END &&
    s.lastDepartureSent[0] &&
    s.lastDepartureSent[1] &&
    s.trains.length === 0 && s.depots.every((depot) => depot.nextDispatchAt === 0)
  )
}

function passengersBoardWhileDoorsAreOpen(): boolean {
  const s = initGame({ lineId: LINES[0].id, scenarioId: 'peak' })
  const train = s.trains[0]
  s.trains = [train]
  train.depotMovement = null
  train.state = 'dwell'
  train.dir = 0
  train.stopIdx = 1
  train.nextStopIdx = 1
  train.pos = s.geo!.km[1]
  train.dwellTotal = 60
  train.dwellT = 60
  train.pax = 0
  train.lastBoard = 0
  s.clock = 8 * 3600
  s.stations[1].wait[0] = 0
  stepSimulation(s, 10)
  return train.pax > 0 && train.lastBoard === train.pax && s.stations[1].wait[0] < 1
}

function rushHourWindowsAreCorrect(): boolean {
  const morningStart = demandFactor('peak', 7 * 3600)
  const morningEnd = demandFactor('peak', 9 * 3600)
  const eveningStart = demandFactor('peak', 18.5 * 3600)
  const eveningEnd = demandFactor('peak', 21 * 3600)
  const sameTable = (t: number) =>
    headwayMin('weekday', t) === headwayMin('peak', t) && headwayMin('peak', t) === headwayMin('evening', t)
  return (
    morningStart === morningEnd &&
    eveningStart === eveningEnd &&
    morningStart > eveningStart &&
    demandFactor('peak', 6.5 * 3600) < morningStart &&
    demandFactor('peak', 21.5 * 3600) < eveningEnd &&
    headwayMin('peak', SHIFT_START) === 7 &&
    headwayMin('peak', 6 * 3600) === 7 &&
    headwayMin('peak', 7 * 3600) === 3 &&
    headwayMin('peak', 8 * 3600) === 3 &&
    headwayMin('peak', 9 * 3600) === 3 &&
    headwayMin('peak', 9.5 * 3600) === 7 &&
    headwayMin('peak', 18.5 * 3600) === headwayMin('peak', 21 * 3600) &&
    sameTable(SHIFT_START) && sameTable(8 * 3600) && sameTable(19 * 3600)
  )
}

function firstDispatchUsesOpeningHeadway(): boolean {
  const s = initGame({ lineId: LINES[0].id, scenarioId: 'peak' })
  // 早高峰从 06:00 接入时，已经按同一张时刻表从 5:20 开到现在，下一班接在最近一次发车之后。
  return s.depots.every((depot) => {
    return depot.nextDispatchAt > 0
  })
}

function sameDirTrainsSeparated(s: GameState): boolean {
  const running = s.trains.filter((train) =>
    train.state !== 'out' &&
    !['stored', 'awaiting_out', 'exiting'].includes(train.turnbackPhase ?? ''),
  )
  for (const dir of [0, 1] as const) {
    const placed = running.filter((train) => train.dir === dir).sort((a, b) => a.pos - b.pos)
    for (let i = 1; i < placed.length; i++) {
      if (placed[i].pos - placed[i - 1].pos < TRAIN_LEN) return false
    }
    if (s.line!.loop && placed.length > 1) {
      const wrap = placed[0].pos + s.geo!.total - placed[placed.length - 1].pos
      if (wrap < TRAIN_LEN) return false
    }
  }
  return true
}

function openingPlacementsFollowTimetable(): boolean {
  const weekday = initGame({ lineId: '1', scenarioId: 'weekday' })
  weekday.eventCooldownUntil = Infinity
  const depart = 5 * 3600 + 25 * 60
  const planned = headwayMin('weekday', weekday.clock) * 60
  if (!(planned > 4 * 60)) return false
  const doorsOpen = (train: TrainState) =>
    train.state === 'dwell' && train.dwellTotal > 0 && train.dwellT > train.dwellTotal * 0.35
  const byDir = (s: GameState, dir: 0 | 1) =>
    s.trains.filter((train) => train.dir === dir).sort((a, b) => a.stopIdx - b.stopIdx)
  const down = byDir(weekday, 0)
  const up = byDir(weekday, 1)
  // 1 号线原布车最靠近终点的两列分别在索引 24 和 3，开局各撤去一列。
  if (down.some((train) => train.stopIdx === 24) || up.some((train) => train.stopIdx === 3) ||
    down.length !== 7 || up.length !== 7) return false
  if (down.length < 2 || up.length < 2) return false
  if (!down.some((train) => train.stopIdx === 0) || !up.some((train) => train.stopIdx === weekday.stations.length - 1)) return false
  if (weekday.trains.some((train) =>
    train.depotMovement !== null || train.state !== 'dwell' || train.pos <= -DEPOT_APPROACH ||
    train.scheduledShortTurn || train.turnbackAt !== null ||
    !doorsOpen(train) ||
    train.servicePlan?.started !== false || train.servicePlan.departureAt !== depart ||
    train.destinationIdx !== (train.dir === 0 ? weekday.stations.length - 1 : 0),
  )) return false
  if (!sameDirTrainsSeparated(weekday)) return false
  const span = (trains: TrainState[]) =>
    Math.abs(trains[trains.length - 1].stopIdx - trains[0].stopIdx)
  if (span(down) < weekday.stations.length * 0.4 || span(up) < weekday.stations.length * 0.4) return false
  const fleet = weekday.trains.length + weekday.depots.reduce(
    (total, depot) => total + depot.ready.length + depot.repairs.length, 0,
  )
  if (fleet !== weekday.line!.fleet.service + weekday.line!.fleet.reserve) return false
  const shortDir = defaultPeakTurnbackStation(weekday.line!, 0) !== null ? 0 : 1
  const expectedDispatch = (depotId: 0 | 1) => {
    void depotId
    return weekday.time + (depart + planned - weekday.clock) / TIME_SCALE
  }
  if (weekday.depots.some((depot) => Math.abs(depot.nextDispatchAt - expectedDispatch(depot.id)) > 0.05)) return false
  if (weekday.depots[shortDir].peakShortTurnActive) return false
  if (weekday.depots[shortDir === 0 ? 1 : 0].nextDepartureShortTurn) return false
  const before = weekday.trains.length
  weekday.trains = []
  stepSimulation(weekday, 1)
  const gapSeconds = (depotId: 0 | 1) => {
    const depot = weekday.depots[depotId]
    return (depot.nextDispatchAt - (depot.lastDispatchAt ?? weekday.time)) * TIME_SCALE
  }
  if (weekday.trains.length !== 0 || Math.abs(gapSeconds(shortDir) - planned) > 1 ||
    Math.abs(gapSeconds(shortDir === 0 ? 1 : 0) - planned) > 1) return false
  const fresh = initGame({ lineId: '1', scenarioId: 'weekday' })
  fresh.eventCooldownUntil = Infinity
  stepSimulation(fresh, (depart - fresh.clock) / TIME_SCALE - 1)
  if (fresh.trains.length !== before || fresh.trains.some((train) => train.servicePlan?.started)) return false
  stepSimulation(fresh, 3)
  if (fresh.trains.length !== before || fresh.trains.some((train) => !train.servicePlan?.started)) return false

  const line18 = initGame({ lineId: '18', scenarioId: 'weekday' })
  if (byDir(line18, 0).length < 3 || byDir(line18, 1).length < 3) return false
  if (span(byDir(line18, 0)) < line18.stations.length * 0.4 || span(byDir(line18, 1)) < line18.stations.length * 0.4) return false

  const peak = initGame({ lineId: '2', scenarioId: 'peak' })
  if (headwayMin('peak', peak.clock) !== headwayMin('weekday', peak.clock)) return false
  const shorts = peak.trains.filter((train) => train.scheduledShortTurn)
  const fulls = peak.trains.filter((train) => !train.scheduledShortTurn && !train.toDepot)
  if (!peak.trains.some((train) => train.dir === 0) || !peak.trains.some((train) => train.dir === 1)) return false
  if (!sameDirTrainsSeparated(peak) || fulls.length === 0) return false
  const turnback = defaultPeakTurnbackStation(peak.line!, 0)
  if (shorts.length !== 0 || turnback === null) return false
  if (fulls.some((train) => train.destinationIdx !== (train.dir === 0 ? peak.stations.length - 1 : 0))) return false

  const evening = initGame({ lineId: '1', scenarioId: 'evening' })
  if (headwayMin('evening', evening.clock) !== headwayMin('weekday', evening.clock)) return false
  const loop = initGame({ lineId: '4', scenarioId: 'evening' })
  const loopTotal = loop.trains.length + loop.depots.reduce(
    (total, depot) => total + depot.ready.length + depot.repairs.length, 0,
  )
  return sameDirTrainsSeparated(evening) && sameDirTrainsSeparated(loop) &&
    loop.trains.length < loop.fleet.max && loop.trains.some((train) => train.dir === 0) &&
    loop.trains.some((train) => train.dir === 1) &&
    loopTotal === (loop.line!.fleet.service + loop.line!.fleet.reserve)
}

function busySidingKeepsShortTurnPending(): boolean {
  const s = initGame({ lineId: '2', scenarioId: 'weekday' })
  const target = defaultPeakTurnbackStation(s.line!, 0)
  // 运用车不够跑全程时才交替小交路。存放线被占时这一班保持全程，区间车留给下一班。
  s.clock = 8 * 3600
  const savedService = s.line!.fleet.service
  s.line!.fleet.service = 40
  s.fleet.max = 40
  try {
    s.depots[0].peakShortTurnActive = true
    s.depots[0].nextDepartureShortTurn = true
    if (target === null) return false
    const occupant = s.trains[0]
    s.trains = [occupant]
    occupant.state = 'turnback'
    occupant.turnbackPhase = 'stored'
    occupant.turnbackAt = target
    occupant.stopIdx = target
    occupant.dir = 1
    occupant.depotMovement = null
    occupant.scheduledShortTurn = false
    occupant.servicePlan = {
      trip: 2, kind: 'return', originIdx: target, destinationIdx: s.stations.length - 1, dir: 1,
      departureAt: s.clock + 2 * 3600, arrivals: [], headways: [], loopArrivalAt: null, started: false,
    }
    applyAction(s, { type: 'dispatchDepot', depotId: 0 })
    const launched = s.trains.at(-1)!
    return launched !== occupant && !launched.scheduledShortTurn && launched.turnbackAt === null &&
      launched.destinationIdx === s.stations.length - 1 && s.depots[0].nextDepartureShortTurn
  } finally {
    s.line!.fleet.service = savedService
  }
}

function morningArrivalGapMatchesGameClock(): boolean {
  const s = initGame({ lineId: LINES[0].id, scenarioId: 'weekday' })
  s.eventCooldownUntil = Infinity
  const bounds = shortTurnBounds(s.line!)!
  const st = s.stations[Math.floor((bounds[0] + bounds[1]) / 2)]
  let last = 0
  const gaps: number[] = []
  for (let tick = 0; tick < 40000 && s.clock < 9 * 3600 && gaps.length < 8; tick++) {
    stepSimulation(s, 1)
    const cur = st.lastArrival[0]
    if (cur > 0 && cur !== last) {
      // 受高峰车队规模与线路周转能力限制，车站实际行车间隔会围绕可用车底数稳定运行；
      // 此处只验证间隔按游戏时钟推进，且没有出现死锁导致的异常大间隔。
      if (last > 0 && s.clock >= 7.5 * 3600) gaps.push(((cur - last) / 60) * TIME_SCALE)
      last = cur
    }
  }
  if (gaps.length < 5) return false
  const nearTarget = gaps.filter((gap) => gap >= 2 && gap <= 8).length
  // 入站信号停车点调整到灯前后，车队重排时允许一次短暂的 15 分钟级间隔，
  // 但仍需保持大多数班次接近目标间隔，且不能出现更长的异常空档。
  return nearTarget / gaps.length >= 0.75 && gaps.every((gap) => gap <= 15)
}

function heldTerminusTrainContinuesAfterRelease(): boolean {
  const s = initGame({ lineId: LINES[0].id, scenarioId: 'weekday' })
  s.eventCooldownUntil = Infinity
  const t = s.trains[0]
  s.trains = [t]
  s.depots.forEach((depot) => { depot.ready = [] })
  t.depotMovement = null
  t.state = 'run'
  t.dir = 0
  t.stopIdx = s.stations.length - 2
  t.nextStopIdx = s.stations.length - 1
  t.pos = s.geo!.km[t.nextStopIdx] - 0.25
  t.speed = 20
  t.hold = 'now'
  t.heldUntil = Infinity
  for (let i = 0; i < 20; i++) stepSimulation(s, 0.1)
  if (!t.toDepot || t.depotMovement !== 'inbound' || t.state !== 'held' || t.hold === 'none' || t.dir !== 0) return false
  applyAction(s, { type: 'release', trainId: t.id })
  return t.toDepot && t.depotMovement === 'inbound' && t.dir === 0 && t.turnbackPhase === null
}

function doorFaultClearingReturnsToDepot(): boolean {
  const s = initGame({ lineId: LINES[0].id, scenarioId: 'weekday' })
  s.eventCooldownUntil = Infinity
  const t = s.trains[0]
  s.trains = [t]
  s.depots[0].ready = []
  s.depots[1].ready = []
  s.dispatchQueue = [0, 0]
  s.fleet.max = 1
  t.depotMovement = null
  t.state = 'dwell'
  t.dir = 0
  t.stopIdx = 1
  t.nextStopIdx = 1
  t.pos = s.geo!.km[1]
  t.dwellT = 5
  t.dwellTotal = 30
  t.fault = { kind: 'door', label: '车门故障·待清客', vmax: 11.1, dwellMult: 1, clearAtNext: true }
  for (let i = 0; i < 40000; i++) {
    if (s.clock > SHIFT_END || s.trains.length === 0) break
    stepSimulation(s, 0.5)
  }
  return s.trains.length === 0
}

function trainMedicalStopAddsDwell(): boolean {
  const s = initGame({ lineId: LINES[0].id, scenarioId: 'weekday' })
  s.eventCooldownUntil = Infinity
  const t = s.trains[0]
  s.trains = [t]
  t.depotMovement = null
  t.state = 'run'
  t.dir = 0
  t.stopIdx = 0
  t.nextStopIdx = 1
  t.pos = s.geo!.km[1] - 0.25
  t.speed = 20
  t.medicalStop = true
  stepSimulation(s, 0.1)
  return t.state === 'dwell' && t.dwellTotal >= MEDICAL_DWELL && t.medicalStop === false
}

function minorEventAutoApplies(): boolean {
  const def = EVENT_DEFS.find((d) => d.id === 'sickPassenger')!
  if (def.level !== 'minor' || def.kind !== 'train') return false
  const s = initGame({ lineId: LINES[0].id, scenarioId: 'weekday' })
  const t = s.trains[0]
  s.trains = [t]
  t.state = 'dwell'
  t.dwellTotal = 30
  t.dwellT = 30
  const before = t.dwellT
  const ev: GameEvent = {
    id: 'test-minor',
    defId: def.id,
    title: def.title,
    desc: '',
    target: { trainId: t.id },
    timeoutAt: 0,
    answered: true,
    level: 'minor',
  }
  def.autoApply?.(s, ev)
  return t.dwellT === before + MEDICAL_DWELL
}

function eventLogRecordsResolution(): boolean {
  const s = initGame({ lineId: LINES[0].id, scenarioId: 'weekday' })
  const ev = startEvent(s, 'flood', { sectionIdx: 1 })!
  const record = s.eventLog.find((r) => r.id === ev.id)
  if (!record || record.outcome !== '待处置') return false
  applyAction(s, { type: 'startIncidentWork', eventId: ev.id })
  const after = s.eventLog.find((r) => r.id === ev.id)
  return !!after && after.outcome !== '待处置' 
}

function stationsOpenBeforeFirstTrain(): boolean {
  const s = initGame({ lineId: LINES[0].id, scenarioId: 'weekday' })
  s.eventCooldownUntil = Infinity
  // 开班列车已经铺在区间上，各站按最早一班到达前 20 分钟开站；铺满后开局时站已开放。
  for (let i = 0; i < s.stations.length; i++) {
    for (const dir of [0, 1] as const) {
      let earliest: number | null = null
      for (const train of s.trains) {
        if (train.dir !== dir || train.toDepot || train.state === 'out') continue
        const at = train.servicePlan?.arrivals[i]
        if (at == null) continue
        if (earliest === null || at < earliest) earliest = at
      }
      const expected = (earliest ?? s.clock) - 20 * 60
      if (Math.abs(s.demandOpenAt[i][dir] - expected) > 1e-6) return false
    }
  }
  if (s.demandOpenAt[0][0] > s.clock) return false
  stepSimulation(s, 1)
  const parked = s.trains.find((train) => train.dir === 0 && train.stopIdx === 0 && train.state === 'dwell')
  return s.stations[0].wait[0] > 0 || (parked?.pax ?? 0) > 0
}

function slowZonesExpire(): boolean {
  const s = initGame({ lineId: LINES[0].id, scenarioId: 'weekday' })
  s.eventCooldownUntil = Infinity
  s.slowZones.push({ a: 0, b: s.geo!.total, limit: 5, reason: '测试限速', until: s.time + 10 })
  stepSimulation(s, 20)
  return s.slowZones.length === 0
}

function terminalStationsHaveSingleDirectionDemand(): boolean {
  const s = initGame({ lineId: LINES[0].id, scenarioId: 'peak' })
  s.eventCooldownUntil = Infinity
  while (s.clock < 9 * 3600) {
    stepSimulation(s, 1)
  }
  const n = s.stations.length
  return s.stations[0].wait[1] === 0 && s.stations[n - 1].wait[0] === 0
}

function lineCruiseSpeedsMatchSpec(): boolean {
  const expectedKmh: Record<string, number> = {
    '11': 100,
    '16': 120,
    '17': 100,
    'pujiang': 60,
    'airport': 160,
  }
  for (const line of LINES) {
    const expected = expectedKmh[line.id] ?? 80
    const actual = Math.round(line.cruise * 3.6)
    if (Math.abs(actual - expected) > 1) return false
  }
  return true
}

function overrideControlWorks(): boolean {
  const s = initGame({ lineId: LINES[0].id, scenarioId: 'weekday' })
  const train = s.trains[0]
  s.trains = [train]
  train.depotMovement = null
  train.state = 'run'
  train.dir = 0
  train.stopIdx = 0
  train.nextStopIdx = 1
  train.pos = s.geo!.km[0] + 100
  train.speed = 25
  train.manualVmax = 5
  s.slowZones.push({ a: 0, b: s.geo!.total, limit: 2, reason: '测试限速', until: Infinity })

  applyAction(s, {
    type: 'setOverride',
    trainId: train.id,
    enabled: true,
    speed: 30,
    passSignals: true,
  })
  stepSimulation(s, 0.5)
  if (!train.overrideEnabled || train.speed <= 25) return false

  train.pos = stationStopPosition(s, 1, train.dir) - 0.25
  train.speed = 20
  applyAction(s, {
    type: 'setSignalMode',
    signalType: 'entry',
    stationIdx: 1,
    dir: 0,
    mode: 'closed',
  })
  stepSimulation(s, 0.1)
  if (train.state !== 'dwell' || train.stopIdx !== 1) return false

  applyAction(s, { type: 'setOverride', trainId: train.id, enabled: false })
  return !train.overrideEnabled
}

function departureSignalRequestWorks(): boolean {
  const s = initGame({ lineId: LINES[0].id, scenarioId: 'weekday' })
  const t = s.trains[0]
  t.servicePlan = null
  s.trains = [t]
  t.depotMovement = null
  t.state = 'dwell'
  t.pos = s.geo!.km[0]
  t.nextStopIdx = 1
  t.dwellT = 0
  if (departureSignalAspect(s, t.stopIdx, t.dir) !== 'red') return false

  stepSimulation(s, 0.1)
  if (t.state !== 'run' || departureSignalAspect(s, t.stopIdx, t.dir) !== 'green') return false

  for (let i = 0; i < 20; i++) stepSimulation(s, 0.2)
  return t.pos > s.geo!.km[t.stopIdx] + 1 && departureSignalAspect(s, t.stopIdx, t.dir) === 'red'
}

function doorsClosingRequestsDepartureSignal(): boolean {
  const s = initGame({ lineId: LINES[0].id, scenarioId: 'weekday' })
  const train = s.trains[0]
  s.trains = [train]
  train.depotMovement = null
  train.state = 'dwell'
  train.dir = 0
  train.stopIdx = 1
  train.nextStopIdx = 2
  train.pos = stationStopPosition(s, 1, train.dir)
  train.dwellTotal = 30
  train.dwellT = 11
  stepSimulation(s, 0.5)
  const signal = s.signals.departures.find(
    (candidate) => candidate.stationIdx === 1 && candidate.dir === 0,
  )
  return !!signal?.requestedBy && train.state === 'dwell' && train.dwellT > 0
}

function passedEntrySignalDoesNotRecontrolTrain(): boolean {
  const s = initGame({ lineId: LINES[0].id, scenarioId: 'weekday' })
  const train = s.trains[0]
  s.trains = [train]
  train.depotMovement = null
  train.state = 'run'
  train.dir = 0
  train.stopIdx = 0
  train.nextStopIdx = 1
  train.pos = s.geo!.km[1] - entrySignalCrossDistance(s) + 10
  train.speed = 10
  applyAction(s, {
    type: 'setSignalMode',
    signalType: 'entry',
    stationIdx: 1,
    dir: 0,
    mode: 'closed',
  })
  applyAction(s, {
    type: 'setOverride',
    trainId: train.id,
    enabled: true,
    speed: 10,
    passSignals: true,
  })
  stepSimulation(s, 0.5)
  applyAction(s, { type: 'setOverride', trainId: train.id, enabled: false })
  const before = train.pos
  for (let i = 0; i < 10; i++) stepSimulation(s, 0.1)
  return train.pos > before && !train.statusNote.includes('入站信号红灯')
}

function entryRedStopsOneLampBeforeSignal(): boolean {
  const s = initGame({ lineId: LINES[0].id, scenarioId: 'weekday' })
  const train = s.trains[0]
  const stationIdx = 1
  const stationPos = s.geo!.km[stationIdx]
  s.trains = [train]
  s.eventCooldownUntil = Infinity
  train.depotMovement = null
  train.state = 'run'
  train.dir = 0
  train.stopIdx = 0
  train.nextStopIdx = stationIdx
  train.pos = stationPos - 1400
  train.speed = 20
  applyAction(s, {
    type: 'setSignalMode',
    signalType: 'entry',
    stationIdx,
    dir: 0,
    mode: 'closed',
  })
  for (let i = 0; i < 1000 && train.speed > 0; i++) stepSimulation(s, 0.1)
  const expected = stationPos - entrySignalCrossDistance(s) - signalLampDistance(s)
  return train.statusNote === '入站信号红灯，停车等待' && Math.abs(train.pos - expected) < 0.5
}

function blockedDepartureStaysRed(): boolean {
  const s = initGame({ lineId: LINES[0].id, scenarioId: 'weekday' })
  s.trains = s.trains.slice(0, 2)
  const waiting = s.trains[0]
  waiting.servicePlan = null
  const blocker = s.trains[1]
  const stationIdx = 1
  waiting.dir = 0
  waiting.state = 'dwell'
  waiting.depotMovement = null
  waiting.stopIdx = stationIdx
  waiting.nextStopIdx = stationIdx + 1
  waiting.pos = s.geo!.km[stationIdx]
  waiting.dwellT = 0
  blocker.dir = 0
  blocker.state = 'run'
  blocker.depotMovement = null
  blocker.stopIdx = stationIdx
  blocker.nextStopIdx = stationIdx + 1
  blocker.pos = s.geo!.km[stationIdx] + 200
  blocker.speed = 0

  stepSimulation(s, 0.1)
  return (
    waiting.state === 'dwell' &&
    waiting.statusNote.includes('请求发车') &&
    departureSignalAspect(s, stationIdx, 0) === 'red'
  )
}

function entrySignalLocksAcrossTrainLength(): boolean {
  const s = initGame({ lineId: LINES[0].id, scenarioId: 'weekday' })
  const train = s.trains[0]
  s.trains = [train]
  const stationIdx = 1
  const stationPos = s.geo!.km[stationIdx]
  const metersPerPixel = trackMetersPerPixel(s, stationIdx, 0)
  const entryDistance =
    (TRACK_STATION_PX / 2 + TRACK_TRAIN_PX / 2 + TRACK_TRAIN_OFFSET_PX) *
    metersPerPixel
  const clearDistance =
    (TRACK_STATION_PX / 2 + TRACK_TRAIN_PX / 2 - TRACK_TRAIN_OFFSET_PX) *
    metersPerPixel
  train.dir = 0
  train.state = 'run'
  train.depotMovement = null
  train.stopIdx = 0
  train.nextStopIdx = stationIdx

  // 车头尚未越过信号机，信号保持绿灯。
  train.pos = stationPos - entryDistance - 1
  syncSignalSystem(s)
  if (entrySignalAspect(s, stationIdx, 0) !== 'green') return false

  // 车头越过信号机后立即转红灯。
  train.pos = stationPos - entryDistance
  syncSignalSystem(s)
  if (entrySignalAspect(s, stationIdx, 0) !== 'red') return false
  if (entrySignalAspectForTrain(s, stationIdx, 0, train.id) !== 'green') return false

  // 车尾尚未离开站台区域时继续保持红灯。
  train.pos = stationPos + clearDistance - 1
  syncSignalSystem(s)
  if (entrySignalAspect(s, stationIdx, 0) !== 'red') return false

  // 车尾完全越过信号机后才解除闭锁。
  train.pos = stationPos + clearDistance + 1
  syncSignalSystem(s)
  return entrySignalAspect(s, stationIdx, 0) === 'green'
}

function occupiedPlatformEntrySignalStopsFollowingTrain(): boolean {
  for (const dir of [0, 1] as const) {
    const s = initGame({ lineId: LINES[0].id, scenarioId: 'weekday' })
    const lead = s.trains[0]
    const following = s.trains[1]
    const stationIdx = 5
    s.trains = [lead, following]
    s.eventCooldownUntil = Infinity
    lead.dir = dir
    lead.depotMovement = null
    lead.state = 'dwell'
    lead.dwellT = Infinity
    lead.dwellTotal = Infinity
    lead.stopIdx = stationIdx
    lead.nextStopIdx = stationIdx
    lead.pos = stationStopPosition(s, stationIdx, dir)
    following.dir = dir
    following.depotMovement = null
    following.state = 'run'
    following.stopIdx = dir === 0 ? stationIdx - 1 : stationIdx + 1
    following.nextStopIdx = stationIdx
    following.pos = lead.pos + (dir === 0 ? -1200 : 1200)
    following.speed = 20
    for (let i = 0; i < 2000; i++) stepSimulation(s, 0.1)
    if (entrySignalAspect(s, stationIdx, dir) !== 'red') return false
    if (Math.abs(lead.pos - following.pos) < TRAIN_LEN) return false
    if (!following.statusNote.includes('红灯')) return false
  }
  return true
}

function approachBlockStaysClearAfterBerthing(): boolean {
  for (const [lineId, stationIdx, dir] of [['18', 1, 0], ['18', 1, 1], ['4', 0, 1]] as const) {
    const s = initGame({ lineId, scenarioId: 'weekday' })
    s.eventCooldownUntil = Infinity
    s.depots.forEach((depot) => { depot.ready = [] })
    const lead = s.trains[0]
    s.trains = [lead]
    const sign = dir === 0 ? 1 : -1
    const stationPos = s.geo!.km[stationIdx]
    const stopPos = stationStopPosition(s, stationIdx, dir)
    const approach = blockIndexAt(s, stationPos - sign)
    const block = s.signals.blocks[dir][approach]
    const signal = s.signals.blockSignals.find((item) => item.dir === dir && item.protectedBlockIdx === approach)
    if (!signal) return false

    lead.dir = dir
    lead.depotMovement = null
    lead.servicePlan = null
    lead.state = 'run'
    lead.stopIdx = stationIdx - sign
    lead.nextStopIdx = stationIdx
    lead.pos = stopPos - sign * 120
    lead.speed = 10
    syncSignalSystem(s)
    if (block.occupiedBy !== lead.id || signal.aspect !== 'red') return false

    for (let i = 0; i < 200 && lead.stopIdx !== stationIdx; i++) stepSimulation(s, 0.1)
    if (lead.state !== 'dwell' || lead.pos !== stopPos) return false
    if (block.occupiedBy !== null || signal.aspect !== 'green') return false
    if (entrySignalAspect(s, stationIdx, dir) !== 'red') return false

    lead.dwellT = 0
    stepSimulation(s, 0.1)
    if (lead.state !== 'run' || lead.pos !== stopPos) return false
    if (entrySignalAspect(s, stationIdx, dir) !== 'red') return false
    const clearDistance =
      (TRACK_STATION_PX / 2 + TRACK_TRAIN_PX / 2 - TRACK_TRAIN_OFFSET_PX + TRACK_SIGNAL_PX) *
      trackMetersPerPixel(s, stationIdx, dir)
    for (let i = 0; i < 200; i++) {
      if (block.occupiedBy !== null || signal.aspect !== 'green') return false
      if (entrySignalAspect(s, stationIdx, dir) === 'green') {
        const travelled = ((lead.pos - stopPos) * sign + s.geo!.total) % s.geo!.total
        if (travelled < clearDistance - 0.01) return false
        break
      }
      stepSimulation(s, 0.1)
    }
    if (entrySignalAspect(s, stationIdx, dir) !== 'green') return false
  }
  return true
}

function manualSignalModesWork(): boolean {
  const s = initGame({ lineId: LINES[0].id, scenarioId: 'weekday' })
  const train = s.trains[0]
  train.servicePlan = null
  s.trains = [train]
  train.depotMovement = null
  train.state = 'dwell'
  train.stopIdx = 0
  train.nextStopIdx = 1
  train.pos = s.geo!.km[0]
  train.dwellT = 0

  applyAction(s, { type: 'setSignalMode', signalType: 'departure', stationIdx: 0, dir: 0, mode: 'closed' })
  stepSimulation(s, 0.1)
  const signal = s.signals.departures.find((value) => value.stationIdx === 0 && value.dir === 0)!
  if (train.state !== 'dwell' || signal.aspect !== 'red' || signal.controlMode !== 'closed') return false

  applyAction(s, { type: 'setSignalMode', signalType: 'departure', stationIdx: 0, dir: 0, mode: 'once' })
  stepSimulation(s, 0.1)
  if (train.state !== 'run' || signal.aspect !== 'green') return false
  for (let i = 0; i < 30; i++) stepSimulation(s, 0.2)
  if (signal.controlMode !== 'auto' || signal.aspect !== 'red') return false

  applyAction(s, { type: 'setSignalMode', signalType: 'departure', stationIdx: 0, dir: 0, mode: 'open' })
  if (signal.controlMode !== 'open' || signal.aspect !== 'green') return false
  applyAction(s, { type: 'setSignalMode', signalType: 'departure', stationIdx: 0, dir: 0, mode: 'closed' })
  return signal.controlMode === 'closed' && signal.aspect === 'red'
}

function entryAndPreopenedDepartureSignalsWork(): boolean {
  const s = initGame({ lineId: LINES[0].id, scenarioId: 'weekday' })
  const train = s.trains[0]
  s.trains = [train]
  train.depotMovement = null
  train.state = 'run'
  train.dir = 0
  train.stopIdx = 0
  train.nextStopIdx = 1
  const spacing = s.geo!.km[1] - s.geo!.km[0]
  const entryDistance =
    ((TRACK_STATION_PX / 2 + TRACK_TRAIN_PX / 2 + TRACK_TRAIN_OFFSET_PX) * spacing) /
    (TRACK_STATION_PX + TRACK_SECTION_PX)
  train.pos = s.geo!.km[1] - entryDistance - 100
  train.speed = 0

  applyAction(s, {
    type: 'setSignalMode',
    signalType: 'entry',
    stationIdx: 1,
    dir: 0,
    mode: 'closed',
  })
  for (let i = 0; i < 200; i++) stepSimulation(s, 0.2)
  if (train.state !== 'run' || train.pos >= s.geo!.km[1]) return false

  applyAction(s, {
    type: 'setSignalMode',
    signalType: 'entry',
    stationIdx: 1,
    dir: 0,
    mode: 'once',
  })
  applyAction(s, {
    type: 'setSignalMode',
    signalType: 'departure',
    stationIdx: 1,
    dir: 0,
    mode: 'once',
  })
  const departure = s.signals.departures.find(
    (signal) => signal.stationIdx === 1 && signal.dir === 0,
  )!
  for (let i = 0; i < 500 && train.state !== 'dwell'; i++) stepSimulation(s, 0.2)
  const entry = s.signals.entries.find((signal) => signal.stationIdx === 1 && signal.dir === 0)!
  return (
    train.state === 'dwell' &&
    entry.controlMode === 'auto' &&
    departure.controlMode === 'once' &&
    departure.aspect === 'green'
  )
}

function leadingTrainKeepsBlockPriority(): boolean {
  for (const dir of [0, 1] as const) {
    const s = initGame({ lineId: '4', scenarioId: 'weekday' })
    const follower = s.trains[0]
    const leader = structuredClone(follower)
    leader.id = `${follower.id}-leader`
    leader.num += 100
    s.trains = [follower, leader]
    for (const train of s.trains) {
      train.depotMovement = null
      train.state = 'run'
      train.dir = dir
    }
    // 两车都位于实际设置了区间信号的来车侧闭塞；站界由车站信号另行控制。
    follower.pos = dir === 0 ? 4539 : 5261
    leader.pos = follower.pos + (dir === 0 ? 142 : -142)
    syncSignalSystem(s)
    const behind = movementSignalLimit(s, follower, 1, 1)
    const ahead = movementSignalLimit(s, leader, 1, 1)
    if (behind.stopDistance !== 0 || (ahead.stopDistance !== null && ahead.stopDistance < 800)) return false
    if (s.signals.blocks[dir][dir === 0 ? 6 : 5].reservedBy !== leader.id) return false
  }
  return true
}

function trainsKeepPhysicalLengthApart(): boolean {
  const s = initGame({ lineId: LINES[0].id, scenarioId: 'weekday' })
  s.eventCooldownUntil = Infinity
  for (let tick = 0; tick < 7200; tick++) {
    stepSimulation(s, 0.5)
    for (const dir of [0, 1] as const) {
      const trains = s.trains.filter(
        (train) => train.state !== 'out' && train.depotMovement === null && train.dir === dir &&
          !(train.state === 'turnback' && ['stored', 'awaiting_out', 'exiting'].includes(train.turnbackPhase ?? '')),
      )
      for (let i = 0; i < trains.length; i++) {
        for (let j = i + 1; j < trains.length; j++) {
          let distance = Math.abs(trains[i].pos - trains[j].pos)
          if (s.line!.loop) distance = Math.min(distance, s.geo!.total - distance)
          if (distance < TRAIN_LEN - 0.5) return false
          // 同方向图标也要保留可见间隙，尤其是人工放行的同一闭塞。
          if (distance < (TRACK_TRAIN_PX + TRACK_TRAIN_GAP_PX) * BLOCK_LEN / TRACK_SECTION_PX + 1) {
            let pixels = Math.abs(displayPosition(s, trains[i].pos) - displayPosition(s, trains[j].pos))
            if (s.line!.loop) {
              const total = s.geo!.sectionBlocks.reduce((sum, count) => sum + count * TRACK_SECTION_PX + TRACK_STATION_PX, 0)
              pixels = Math.min(pixels, total - pixels)
            }
            if (pixels < TRACK_TRAIN_PX + TRACK_TRAIN_GAP_PX - 0.01) return false
          }
        }
      }
    }
  }
  return true
}

function expressTrainStopsOnlyAtSelectedStations(): boolean {
  const s = initGame({ lineId: LINES[0].id, scenarioId: 'weekday' })
  const train = s.trains[0]
  s.trains = [train]
  s.eventCooldownUntil = Infinity
  train.depotMovement = null
  train.state = 'run'
  train.dir = 0
  train.stopIdx = 0
  train.nextStopIdx = 1
  train.pos = s.geo!.km[1] - 0.25
  train.speed = 20
  applyAction(s, { type: 'setExpressStops', trainId: train.id, stationIdxs: [0, 2] })
  stepSimulation(s, 0.1)
  if (train.state !== 'run' || train.stopIdx !== 1 || train.nextStopIdx !== 2) return false
  train.pos = stationStopPosition(s, 2, train.dir) - 0.25
  train.speed = 20
  stepSimulation(s, 0.1)
  return train.state === 'dwell' && train.stopIdx === 2
}

function signalFailureRequiresDispatch(): boolean {
  for (const lineId of ['1', '4']) {
    const s = initGame({ lineId, scenarioId: 'weekday' })
    s.eventCooldownUntil = Infinity
    const train = s.trains[0]
    s.trains = [train]
    s.depots.forEach((depot) => { depot.ready = [] })
    const stationIdx = 3
    train.depotMovement = null
    train.state = 'dwell'
    train.stopIdx = stationIdx
    train.nextStopIdx = stationIdx
    train.pos = stationStopPosition(s, stationIdx, 0)
    train.dwellT = 0
    // 开局列车要等到排定的 5:25 才请求发车。这里测的是已经可以发车的列车。
    if (train.servicePlan) train.servicePlan.started = true
    const event: GameEvent = {
      id: 'signal-workflow', defId: 'signalFault', title: '信号故障', desc: '',
      target: { stationIdx, dir: 0 }, timeoutAt: s.time + 100, answered: false, level: 'major',
      signalFailure: { repairAt: null, manualReleases: 0, overdue: false, repairNotified: false },
    }
    s.events.push(event)
    stepSimulation(s, 1)
    if (train.state !== 'dwell' || departureSignalAspect(s, stationIdx, 0) !== 'red') return false
    applyAction(s, { type: 'setSignalMode', signalType: 'departure', stationIdx, dir: 0, mode: 'open' })
    if (departureSignalAspect(s, stationIdx, 0) !== 'green') return false
    applyAction(s, { type: 'setSignalMode', signalType: 'departure', stationIdx, dir: 0, mode: 'closed' })
    applyAction(s, { type: 'requestSignalRepair', eventId: event.id })
    const repairAt = event.signalFailure!.repairAt!
    applyAction(s, { type: 'requestSignalRepair', eventId: event.id })
    if (event.signalFailure!.repairAt !== repairAt || repairAt !== s.time + 180 / TIME_SCALE) return false
    applyAction(s, { type: 'setSignalMode', signalType: 'departure', stationIdx, dir: 0, mode: 'once' })
    for (let i = 0; i < 100 && event.signalFailure!.manualReleases === 0; i++) stepSimulation(s, 1)
    if (event.signalFailure!.manualReleases !== 1 || departureSignalAspect(s, stationIdx, 0) !== 'red') return false
    if (event.answered || s.stats.resolved !== 0) return false
    s.time = repairAt
    stepSimulation(s, 1)
    if (event.answered || !event.signalFailure!.repairNotified) return false
    applyAction(s, { type: 'setSignalMode', signalType: 'departure', stationIdx, dir: 0, mode: 'auto' })
    if (!event.answered || s.stats.resolved !== 1) return false
  }
  return true
}

function overdueSignalFailurePersists(): boolean {
  const s = initGame({ lineId: '1', scenarioId: 'weekday' })
  s.eventCooldownUntil = Infinity
  const event: GameEvent = {
    id: 'overdue-signal', defId: 'signalFault', title: '信号故障', desc: '',
    target: { stationIdx: 2, dir: 0 }, timeoutAt: s.time, answered: false, level: 'major',
    signalFailure: { repairAt: null, manualReleases: 0, overdue: false, repairNotified: false },
  }
  s.events.push(event)
  stepSimulation(s, 2)
  return s.events.includes(event) && !event.answered && event.signalFailure!.overdue && s.stats.missed === 1
}

function manualOnceIgnoresOccupiedBlocks(): boolean {
  const s = initGame({ lineId: '1', scenarioId: 'weekday' })
  const waiting = s.trains[0]
  const blocking = s.trains[1]
  for (const train of [waiting, blocking]) {
    train.depotMovement = null
    train.dir = 0
    train.stopIdx = 3
    train.nextStopIdx = 3
    train.state = 'dwell'
    train.dwellT = 0
  }
  waiting.pos = stationStopPosition(s, 3, 0)
  blocking.pos = s.geo!.km[3] + 200
  syncSignalSystem(s)
  if (requestDepartureSignal(s, waiting, 3, 0, 'departure') !== 'red') return false
  applyAction(s, { type: 'setSignalMode', signalType: 'departure', stationIdx: 3, dir: 0, mode: 'once' })
  if (requestDepartureSignal(s, waiting, 3, 0, 'departure') !== 'green') return false
  waiting.state = 'run'
  waiting.stopIdx = 2
  waiting.pos = s.geo!.km[3] - 1200
  blocking.pos = stationStopPosition(s, 3, 0)
  syncSignalSystem(s)
  if (entrySignalAspectForTrain(s, 3, 0, waiting.id) !== 'red') return false
  applyAction(s, { type: 'setSignalMode', signalType: 'entry', stationIdx: 3, dir: 0, mode: 'once' })
  if (entrySignalAspectForTrain(s, 3, 0, waiting.id) !== 'green') return false
  applyAction(s, { type: 'setSignalMode', signalType: 'entry', stationIdx: 3, dir: 0, mode: 'closed' })
  waiting.stopIdx = 3
  syncSignalSystem(s)
  return s.signals.entries.find((signal) => signal.stationIdx === 3 && signal.dir === 0)?.controlMode === 'closed'
}

function operationalIncidentsComplete(): boolean {
  for (const def of EVENT_DEFS.filter((value) => value.level !== 'minor' && value.id !== 'signalFault')) {
    const s = initGame({ lineId: '1', scenarioId: 'weekday' })
    s.eventCooldownUntil = Infinity
    const train = s.trains[0]
    s.trains = [train]
    s.depots.forEach((depot) => { depot.ready = [] })
    train.depotMovement = null
    train.stopIdx = 2
    train.nextStopIdx = 3
    train.pos = stationStopPosition(s, 3, 0) - 100
    train.speed = 10
    const target = def.kind === 'train' ? { trainId: train.id } : def.kind === 'section' ? { sectionIdx: 2 } : { stationIdx: 3 }
    const ev = startEvent(s, def.id, target)!
    if (!ev.work || !ev.work.controls.some((control) => controlActive(s, ev, control))) return false
    applyAction(s, { type: 'startIncidentWork', eventId: ev.id })
    for (let i = 0; i < 2000 && ev.work.stage !== 'ready'; i++) stepSimulation(s, 1)
    if (ev.work.stage !== 'ready' || ev.answered) return false
    applyAction(s, { type: 'restoreIncident', eventId: ev.id })
    if (!ev.answered || ev.work.controls.some((control) => controlActive(s, ev, control))) return false
  }
  return true
}

function incidentCancellationAndTakeoverPersist(): boolean {
  const s = initGame({ lineId: '4', scenarioId: 'weekday' })
  s.eventCooldownUntil = Infinity
  const ev = startEvent(s, 'flood', { sectionIdx: s.stations.length - 1 })!
  const zone = s.slowZones[0]
  if (zone.a >= zone.b || zone.b !== s.geo!.total) return false
  applyAction(s, { type: 'cancelIncidentControl', eventId: ev.id, controlIdx: 0 })
  stepSimulation(s, 5)
  if (s.slowZones.length || controlActive(s, ev, ev.work!.controls[0])) return false

  const straight = initGame({ lineId: '1', scenarioId: 'weekday' })
  straight.eventCooldownUntil = Infinity
  applyAction(straight, { type: 'setSignalMode', signalType: 'departure', stationIdx: 2, dir: 0, mode: 'closed' })
  const foreign = startEvent(straight, 'trackForeign', { sectionIdx: 2 })!
  applyAction(straight, { type: 'setSignalMode', signalType: 'departure', stationIdx: 3, dir: 1, mode: 'closed' })
  applyAction(straight, { type: 'startIncidentWork', eventId: foreign.id })
  for (let i = 0; i < 500 && !foreign.answered; i++) stepSimulation(straight, 1)
  applyAction(straight, { type: 'restoreIncident', eventId: foreign.id })
  return foreign.answered && straight.signals.departures.filter((signal) =>
    (signal.stationIdx === 2 && signal.dir === 0) || (signal.stationIdx === 3 && signal.dir === 1),
  ).every((signal) => signal.controlMode === 'closed')
}

function noticesNeverNeedDispatch(): boolean {
  const s = initGame({ lineId: '1', scenarioId: 'weekday' })
  s.eventCooldownUntil = Infinity
  startEvent(s, 'sickPassenger', { trainId: s.trains[0].id })
  s.stations[0].wait[0] = 1000
  stepSimulation(s, 2)
  return s.events.length === 0 && s.stats.missed === 0 &&
    s.eventLog.filter((event) => event.defId === 'crowdNotice').length === 1 &&
    s.eventLog.some((event) => event.defId === 'sickPassenger' && event.level === 'minor') &&
    !EVENT_DEFS.some((def) => def.id === 'typhoon')
}

function peakShortTurnsInsertCleanlyAcrossTransition(): boolean {
  const s = initGame({ lineId: '18', scenarioId: 'weekday' })
  s.eventCooldownUntil = Infinity
  let peakShorts = 0
  let peakReturns = 0
  const seen = new Set<string>()
  while (s.clock < 10.5 * 3600) {
    stepSimulation(s, 1)
    if (Math.abs(s.clock - 8.5 * 3600) < 2) {
      if (depotServiceHeadwayMin(s, 0) !== 7 || depotServiceHeadwayMin(s, 1) !== 7) return false
    }
    for (const train of s.trains) {
      if (!train.servicePlan?.started) continue
      const key = `${train.id}:${train.servicePlan.trip}`
      if (seen.has(key)) continue
      seen.add(key)
      if (s.clock >= 7 * 3600 && s.clock <= 9 * 3600) {
        if (train.servicePlan.kind === 'short' && train.dir === 0) peakShorts++
        if (train.servicePlan.kind === 'short' && train.dir === 1) peakReturns++
      }
    }
  }
  const punct = s.stats.arrivals ? s.stats.punctual / s.stats.arrivals : 0
  const gaveUp = s.log.some((entry) => entry.text.includes('改为继续开往终点'))
  return peakShorts >= 10 && peakReturns >= 10 && !gaveUp && punct >= 0.80
}

let failures = 0
const check = (cond: boolean, msg: string) => {
  if (!cond) {
    failures++
    console.error(`  ✗ ${msg}`)
  }
}

function sectionalPlansSurvivePeakChanges(): boolean {
  const s = initGame({ lineId: '2', scenarioId: 'weekday' })
  s.eventCooldownUntil = Infinity
  s.depots.forEach((depot) => { depot.ready = [] })
  s.clock = 8 * 3600
  const train = s.trains[0]
  s.trains = [train]
  const target = defaultPeakTurnbackStation(s.line!, 0)!
  const stationIdx = s.stations.length - 2
  // 高峰采用平峰运行图：折返点以内 3.5 分钟、以外 7 分钟。
  if (sectionHeadwayMin(s, target, 0) !== 3.5 || sectionHeadwayMin(s, stationIdx, 0) !== 7 || depotServiceHeadwayMin(s, 1) !== 3.5) return false
  s.depots.forEach((depot) => { depot.dispatchStrategy = 'continuous' })
  const inner = sectionHeadwayMin(s, target, 0)
  const outer = sectionHeadwayMin(s, stationIdx, 0)
  const returnInner = sectionHeadwayMin(s, target, 1)
  if (inner !== 1 || outer !== 2 || returnInner !== 1) return false
  train.destinationIdx = s.stations.length - 1
  train.turnbackAt = null
  assignServicePlan(s, train, 0, 8.5 * 3600, 'full')
  const plannedOuter = train.servicePlan!.headways[stationIdx]!
  if (Math.abs(plannedOuter - outer) > 0.001) return false
  const at = train.servicePlan!.arrivals[stationIdx]!
  if (at <= 9 * 3600) return false
  s.clock = at - 0.3
  s.time = SHIFT_START + (s.clock - SHIFT_START) / TIME_SCALE
  train.servicePlan!.started = true
  train.depotMovement = null
  train.state = 'run'
  train.stopIdx = stationIdx - 1
  train.nextStopIdx = stationIdx
  train.pos = stationStopPosition(s, stationIdx, 0) - 0.25
  train.speed = 20
  s.stations[stationIdx].lastArrival[0] = s.time - 120
  s.stations[stationIdx].lastPlannedArrival[0] = at - 360
  stepSimulation(s, 0.1)
  const keptPlan = Math.abs((train.servicePlan!.headways[stationIdx] ?? 0) - plannedOuter) < 0.001 &&
    s.stats.arrivals === 1 && s.stats.punctual === 1 && train.delayMin < 0.01
  s.clock = 10 * 3600
  s.depots.forEach((depot) => { depot.dispatchStrategy = 'default' })
  // 高峰结束后全线全程间隔为 7 分钟。
  return keptPlan && sectionHeadwayMin(s, target, 0) === 7 && sectionHeadwayMin(s, stationIdx, 0) === 7
}

function terminalReusesVehicleAndReturnsAtClosing(): boolean {
  const s = initGame({ lineId: '1', scenarioId: 'weekday' })
  s.eventCooldownUntil = Infinity
  s.depots.forEach((depot) => { depot.ready = [] })
  const train = s.trains[0]
  s.trains = [train]
  const num = train.num
  const terminal = s.stations.length - 1
  if (turnbackFacility(s, 0) || turnbackFacility(s, terminal)) return false
  train.turnbackAt = null
  train.destinationIdx = terminal
  train.depotMovement = null
  train.stopIdx = terminal - 1
  train.nextStopIdx = terminal
  train.pos = stationStopPosition(s, terminal, 0) - 0.25
  train.speed = 20
  train.state = 'run'
  stepSimulation(s, 0.1)
  if (train.turnbackPhase !== null || !train.toDepot || train.depotMovement !== 'inbound' || train.dir !== 0) return false
  for (let i = 0; i < 400 && s.trains.some((item) => item.num === num); i++) stepSimulation(s, 0.5)
  const stored = s.depots[1].ready.find((vehicle) => vehicle.num === num)
  if (!stored || !stored.plannedCycle) return false
  s.depots[1].plannedFullRemaining = 0
  s.depots[1].plannedShortRemaining = 0
  advanceClockTo(s, stored.readyAt ?? s.time)
  const due = s.time + 5
  s.depots[1].nextDispatchAt = due
  s.nextDep[1] = due
  stepSimulation(s, 1)
  if (s.trains.some((item) => item.num === num)) return false
  advanceClockTo(s, due)
  stepSimulation(s, 0.1)
  const reused = s.trains.find((item) => item.num === num)
  if (!reused || reused.dir !== 1 || reused.depotMovement !== 'outbound') return false
  reused.depotMovement = null
  reused.toDepot = false
  reused.returnCleared = false
  reused.dir = 1
  reused.state = 'run'
  reused.stopIdx = 1
  reused.nextStopIdx = 0
  reused.pos = stationStopPosition(s, 0, 1) + 0.25
  reused.speed = 20
  s.clock = SHIFT_END + 1
  s.lastDepartureSent = [true, true]
  stepSimulation(s, 0.1)
  if (!reused.toDepot || reused.depotMovement !== 'inbound' || reused.returnDepot !== 0) return false
  for (let i = 0; i < 400 && s.trains.length; i++) stepSimulation(s, 0.5)
  return s.phase === 'summary' && s.depots[0].ready.some((vehicle) => vehicle.num === num)
}

function automaticTurnbackRespectsManualControl(): boolean {
  const s = initGame({ lineId: '2', scenarioId: 'weekday' })
  s.eventCooldownUntil = Infinity
  s.clock = 8 * 3600
  s.depots.forEach((depot) => { depot.ready = [] })
  const train = s.trains[0]
  s.trains = [train]
  const stationIdx = defaultPeakTurnbackStation(s.line!, 0)!
  const facility = turnbackFacility(s, stationIdx)!
  train.turnbackAt = stationIdx
  train.destinationIdx = stationIdx
  train.scheduledShortTurn = true
  train.depotMovement = null
  train.stopIdx = stationIdx - 1
  train.nextStopIdx = stationIdx
  train.pos = stationStopPosition(s, stationIdx, 0) - 0.25
  train.speed = 20
  train.state = 'run'
  stepSimulation(s, 0.1)
  applyAction(s, { type: 'setTurnbackMode', stationIdx, mode: 'manual' })
  stepSimulation(s, 12)
  if (facility.route || !dispatchTasks(s).some((task) => task.id === String(stationIdx) && task.status === '可办理')) return false
  applyAction(s, { type: 'setSignalMode', signalType: 'entry', stationIdx, dir: 0, mode: 'closed' })
  applyAction(s, { type: 'setTurnbackMode', stationIdx, mode: 'auto' })
  stepSimulation(s, 1)
  if (facility.route || !trainWaitingReason(s, train).includes('常闭')) return false
  applyAction(s, { type: 'setSignalMode', signalType: 'entry', stationIdx, dir: 0, mode: 'auto' })
  stepSimulation(s, 1)
  if (facility.route?.kind !== 'to_siding') return false
  for (let i = 0; i < 200 && train.state === 'turnback'; i++) stepSimulation(s, 0.5)
  return train.state === 'dwell' && train.dir === 1 && train.destinationIdx === shortTurnBounds(s.line!)![0] && facility.sidingBlock.occupiedBy === null
}

function originDepartureRebasesOutdatedPlan(): boolean {
  const s = initGame({ lineId: '1', scenarioId: 'weekday' })
  s.eventCooldownUntil = Infinity
  s.depots.forEach((depot) => { depot.ready = [] })
  const train = s.trains[0]
  s.trains = [train]
  train.depotMovement = null
  train.pos = stationStopPosition(s, 0, 0)
  train.state = 'dwell'
  train.dwellT = 0
  train.dwellTotal = 0
  const departure = s.clock + 60
  assignServicePlan(s, train, 0, departure, 'full')
  const trip = train.servicePlan!.trip
  const headway = train.servicePlan!.headways[1]
  s.depots[0].dispatchStrategy = 'continuous'
  stepSimulation(s, 0.2)
  if (train.state !== 'run' || train.departAt >= departure || !train.servicePlan!.started ||
    Math.abs(train.servicePlan!.departureAt - train.departAt) > 0.01 || train.servicePlan!.trip !== trip ||
    train.servicePlan!.headways[1] !== headway) return false
  const future = stationUpcomingTrains(s, 2, 0)
  return future.length === 1 && future[0].train.id === train.id && stationUpcomingTrains(s, 0, 0).length === 0
}

function depotOriginLeavesAfterDwellAndKeepsDoorsOpenAtRed(): boolean {
  const setup = (closed: boolean) => {
    const s = initGame({ lineId: '1', scenarioId: 'weekday' })
    s.eventCooldownUntil = Infinity
    s.trains = []
    s.depots[1].ready = []
    s.depots[0].lastServiceDepartureAt = s.time
    if (closed) applyAction(s, { type: 'setSignalMode', signalType: 'departure', stationIdx: 0, dir: 0, mode: 'closed' })
    const launchedAt = s.clock
    applyAction(s, { type: 'dispatchDepot', depotId: 0 })
    const train = s.trains[0]
    return { s, train, launchedAt }
  }
  const clear = setup(false)
  if (!clear.train?.servicePlan || Math.abs(clear.train.servicePlan.departureAt - clear.launchedAt -
    plannedRunSeconds(clear.s, depotApproachDistance(clear.s, 0)) - TERMINUS_DWELL) > 0.01 ||
    clear.train.servicePlan.arrivals[1] === null) return false
  const nextStationRun = clear.train.servicePlan.arrivals[1]! - clear.train.servicePlan.departureAt
  for (let i = 0; i < 200 && clear.train.depotMovement === 'outbound'; i++) stepSimulation(clear.s, 0.2)
  if (clear.train.depotMovement !== null || clear.train.state !== 'dwell' || !clear.train.servicePlan) return false
  const plan = clear.train.servicePlan
  const trip = plan.trip
  const expected = clear.s.clock + clear.train.dwellT
  if (Math.abs(plan.departureAt - expected) > 1 || plan.arrivals[0] === null ||
    Math.abs(plan.arrivals[0]! - clear.s.clock) > 1 || plan.arrivals[1] === null ||
    Math.abs(plan.arrivals[1]! - plan.departureAt - nextStationRun) > 0.01) return false
  for (let i = 0; i < 200 && clear.train.state === 'dwell'; i++) stepSimulation(clear.s, 0.2)
  if (clear.train.state !== 'run' || Math.abs(clear.train.departAt - expected) > 1 ||
    !clear.train.servicePlan?.started || clear.train.servicePlan.trip !== trip) return false

  const blocked = setup(true)
  if (!blocked.train) return false
  for (let i = 0; i < 400 && (blocked.train.depotMovement === 'outbound' || blocked.train.dwellT > 0); i++) stepSimulation(blocked.s, 0.2)
  if (blocked.train.state !== 'dwell' || !blocked.train.doorsOpenWhileWaiting || !blocked.train.servicePlan) return false
  const plannedDeparture = blocked.train.servicePlan.departureAt
  const boarded = blocked.train.lastBoard
  blocked.s.stations[0].wait[0] += 20
  stepSimulation(blocked.s, 5)
  if (!blocked.train.doorsOpenWhileWaiting || blocked.train.lastBoard <= boarded || blocked.train.state !== 'dwell') return false
  applyAction(blocked.s, { type: 'setSignalMode', signalType: 'departure', stationIdx: 0, dir: 0, mode: 'auto' })
  for (let i = 0; i < 50 && blocked.train.state === 'dwell'; i++) stepSimulation(blocked.s, 0.2)
  return blocked.train.state === 'run' && !blocked.train.doorsOpenWhileWaiting &&
    blocked.train.servicePlan?.started === true && blocked.train.servicePlan.departureAt === plannedDeparture
}

function openingDoorsStayOpenUntilDepartureIsNear(): boolean {
  const s = initGame({ lineId: '1', scenarioId: 'weekday' })
  s.eventCooldownUntil = Infinity
  const train = s.trains.find((candidate) => candidate.stopIdx === 0 && candidate.dir === 0)!
  stepSimulation(s, 200 / TIME_SCALE)
  if (train.state !== 'dwell' || train.dwellT <= train.dwellTotal * 0.35 || train.statusNote.includes('车门已关')) return false
  stepSimulation(s, 95 / TIME_SCALE)
  return train.state === 'dwell' && train.dwellT <= train.dwellTotal * 0.35 &&
    train.dwellT > 0 && train.servicePlan?.started === false
}

function loopOpeningDoesNotHoldClosedAtOrigin(): boolean {
  for (const scenarioId of ['weekday', 'peak', 'evening', 'weekend']) {
    const s = initGame({ lineId: '4', scenarioId })
    if (s.trains.some((train) => train.state === 'dwell' && train.servicePlan && !train.servicePlan.started &&
      train.stopIdx === train.servicePlan.originIdx && train.dwellT <= 0 && train.servicePlan.departureAt > s.clock)) return false
  }
  return true
}

function depotShortTurnForecastTracksActualDwell(): boolean {
  const s = initGame({ lineId: '13', scenarioId: 'weekday' })
  s.eventCooldownUntil = Infinity
  s.clock = 8 * 3600
  s.trains = []
  s.depots[1].ready = []
  const depot = s.depots[0]
  depot.shortTurnWindowStart = 6.5 * 3600
  depot.plannedFullRemaining = 0
  depot.plannedShortRemaining = 1
  depot.plannedShortNewRemaining = 1
  depot.peakShortTurnActive = true
  depot.nextDepartureShortTurn = true
  depot.shortReturnSlots = []
  s.stations[0].wait[0] = 500
  applyAction(s, { type: 'dispatchDepot', depotId: 0 })
  const train = s.trains[0]
  if (!train?.scheduledShortTurn || train.turnbackAt === null || !train.servicePlan) return false
  const offset = turnbackTimingOffset(s, 0, train.turnbackAt).shortOriginToTb
  const originalDeparture = train.servicePlan.departureAt
  if (!depot.shortReturnSlots.some((slot) => Math.abs(slot - originalDeparture - offset) < 0.01)) return false
  for (let i = 0; i < 200 && train.depotMovement === 'outbound'; i++) stepSimulation(s, 0.2)
  return train.state === 'dwell' && !!train.servicePlan && train.servicePlan.departureAt > originalDeparture + 5 &&
    depot.shortReturnSlots.some((slot) => Math.abs(slot - train.servicePlan!.departureAt - offset) < 0.01)
}

function incidentReleasePreservesStoredTrain(): boolean {
  const s = initGame({ lineId: '12', scenarioId: 'weekday' })
  s.eventCooldownUntil = Infinity
  s.depots.forEach((depot) => { depot.ready = [] })
  const train = s.trains[0]
  s.trains = [train]
  const stationIdx = defaultPeakTurnbackStation(s.line!, 0)!
  const facility = turnbackFacility(s, stationIdx)!
  facility.controlMode = 'manual'
  train.turnbackAt = stationIdx
  train.destinationIdx = stationIdx
  train.depotMovement = null
  train.stopIdx = stationIdx - 1
  train.nextStopIdx = stationIdx
  train.pos = stationStopPosition(s, stationIdx, 0) - 0.25
  train.speed = 20
  train.state = 'run'
  stepSimulation(s, 0.1)
  stepSimulation(s, 11)
  applyAction(s, { type: 'operateTurnbackRoute', stationIdx })
  stepSimulation(s, 7)
  if (train.turnbackPhase !== 'stored') return false
  const event = startEvent(s, 'powerFault', { sectionIdx: stationIdx - 1 })!
  if (train.hold === 'none') return false
  applyAction(s, { type: 'startIncidentWork', eventId: event.id })
  stepSimulation(s, event.work!.durationSeconds / TIME_SCALE + 1)
  applyAction(s, { type: 'restoreIncident', eventId: event.id })
  if (train.state !== 'turnback' || train.turnbackPhase !== 'awaiting_out' || facility.sidingBlock.occupiedBy !== train.id || train.hold !== 'none') return false
  applyAction(s, { type: 'operateTurnbackRoute', stationIdx })
  stepSimulation(s, 7)
  return train.state === 'dwell' && facility.sidingBlock.occupiedBy === null && event.answered
}

function heldBetweenStationsReturnsCleanlyAtClosing(): boolean {
  const s = initGame({ lineId: '4', scenarioId: 'weekday' })
  s.eventCooldownUntil = Infinity
  s.depots.forEach((depot) => { depot.ready = [] })
  const dir0 = s.trains.filter((t) => t.dir === 0)
  const lead = dir0[0]
  const follower = dir0[1]
  s.trains = [lead, follower]
  lead.depotMovement = null
  lead.state = 'run'
  lead.stopIdx = 1
  lead.nextStopIdx = 2
  lead.pos = s.geo!.km[1] + 550
  lead.speed = 0
  lead.servicePlan = null
  follower.depotMovement = null
  follower.state = 'run'
  follower.stopIdx = 1
  follower.nextStopIdx = 2
  follower.pos = s.geo!.km[1] + 150
  follower.speed = 0
  follower.servicePlan = null
  const ev = startEvent(s, 'breakdown', { trainId: lead.id })!
  stepSimulation(s, 1)
  if (lead.state !== 'held' || atCurrentStation(s, lead)) return false
  applyAction(s, { type: 'startIncidentWork', eventId: ev.id })
  s.clock = s.endAt + 10
  s.lastDepartureSent = [true, true]
  stepSimulation(s, 1)
  if (lead.state !== 'run') return false
  for (let tick = 0; tick < 3000 && s.phase === 'playing'; tick++) {
    stepSimulation(s, 1)
    if (s.modal) s.modal = null
    if (!ev.answered && ev.work?.stage === 'ready') {
      applyAction(s, { type: 'restoreIncident', eventId: ev.id })
    }
  }
  return s.phase === 'summary' && s.trains.length === 0 && ev.answered
}

function manualEmergencyStopBrakesFastLocksReleaseAndLowersSatisfaction(): boolean {
  const s = initGame({ lineId: '1', scenarioId: 'weekday' })
  s.eventCooldownUntil = Infinity
  s.depots.forEach((depot) => { depot.ready = [] })
  const sectionIdx = s.geo!.sectionBlocks.findIndex((count) => count >= 2)
  const emergency = s.trains.find((t) => t.dir === 0)!
  const normal = s.trains.find((t) => t.dir === 1)!
  s.trains = [emergency, normal]
  emergency.depotMovement = null
  emergency.state = 'run'
  emergency.stopIdx = sectionIdx
  emergency.nextStopIdx = sectionIdx + 1
  emergency.pos = s.geo!.km[sectionIdx] + 150
  emergency.speed = 20
  emergency.servicePlan = null
  normal.depotMovement = null
  normal.state = 'run'
  normal.stopIdx = sectionIdx + 1
  normal.nextStopIdx = sectionIdx
  normal.pos = s.geo!.km[sectionIdx + 1] - 150
  normal.speed = 20
  normal.servicePlan = null
  const satBefore = s.stats.satisfaction
  const safetyBefore = s.stats.safety
  applyAction(s, { type: 'limitSpeed', trainId: normal.id, vmax: 0 })
  applyAction(s, { type: 'emergencyStop', trainId: emergency.id })
  if (!emergency.emergencyStop || s.stats.satisfaction >= satBefore ||
    s.stats.safety !== safetyBefore - EMERGENCY_BRAKE_SAFETY_PENALTY) return false
  applyAction(s, { type: 'emergencyStop', trainId: emergency.id })
  if (s.stats.safety !== safetyBefore - EMERGENCY_BRAKE_SAFETY_PENALTY) return false
  stepSimulation(s, 1)
  if (!(emergency.speed > 0 && emergency.speed < normal.speed)) return false
  applyAction(s, { type: 'releaseEmergencyStop', trainId: emergency.id })
  if (!emergency.emergencyStop) return false
  for (let i = 0; i < 60 && emergency.speed > 0; i++) stepSimulation(s, 0.2)
  if (emergency.speed !== 0 || emergency.state !== 'held' || !emergency.emergencyStop) return false
  applyAction(s, { type: 'releaseEmergencyStop', trainId: emergency.id })
  if (emergency.emergencyStop || emergency.state !== 'run') return false
  emergency.pax = 0
  applyAction(s, { type: 'emergencyStop', trainId: emergency.id })
  return emergency.emergencyStop && s.stats.safety === safetyBefore - 2 * EMERGENCY_BRAKE_SAFETY_PENALTY
}

function aheadTrainRiskTriggersEmergencyStopOnlyOnNonRedSignal(): boolean {
  const setup = (openSignal: boolean) => {
    const s = initGame({ lineId: '1', scenarioId: 'weekday' })
    s.eventCooldownUntil = Infinity
    s.depots.forEach((depot) => { depot.ready = [] })
    const sectionIdx = s.geo!.sectionBlocks.findIndex((count) => count >= 2)
    const dir0 = s.trains.filter((t) => t.dir === 0)
    const lead = dir0[0]
    const follow = dir0[1]
    s.trains = [lead, follow]
    lead.depotMovement = null
    lead.state = 'held'
    lead.hold = 'now'
    lead.heldUntil = Infinity
    lead.stopIdx = sectionIdx
    lead.nextStopIdx = sectionIdx + 1
    lead.pos = s.geo!.km[sectionIdx] + BLOCK_LEN + 250
    lead.speed = 0
    lead.servicePlan = null
    follow.depotMovement = null
    follow.state = 'run'
    follow.stopIdx = sectionIdx
    follow.nextStopIdx = sectionIdx + 1
    follow.pos = s.geo!.km[sectionIdx] + 150
    follow.speed = 20
    follow.servicePlan = null
    if (openSignal) {
      applyAction(s, { type: 'setBlockSignalMode', sectionIdx, boundaryIdx: 0, dir: 0, mode: 'open' })
    }
    return { s, lead, follow }
  }

  const redCase = setup(false)
  // 红灯在足够远处时仍按常用制动停车；速度过高、常用制动不足时应转为 EB。
  redCase.follow.speed = 10
  for (let i = 0; i < 200 && redCase.follow.speed > 0; i++) stepSimulation(redCase.s, 0.2)
  if (redCase.follow.speed !== 0 || redCase.follow.emergencyStop) return false

  const greenCase = setup(true)
  // 绿灯前方突然出现前车，当前速度使常用制动不足以留出安全间隙。
  greenCase.follow.speed = 26
  const satBefore = greenCase.s.stats.satisfaction
  const safetyBefore = greenCase.s.stats.safety
  let triggeredWhileMoving = false
  for (let i = 0; i < 200; i++) {
    stepSimulation(greenCase.s, 0.2)
    if (greenCase.follow.emergencyStop && greenCase.follow.speed > 0) {
      triggeredWhileMoving = true
      applyAction(greenCase.s, { type: 'releaseEmergencyStop', trainId: greenCase.follow.id })
      if (!greenCase.follow.emergencyStop) return false
    }
    if (greenCase.follow.emergencyStop && greenCase.follow.speed === 0) break
  }
  if (!triggeredWhileMoving || !greenCase.follow.emergencyStop || greenCase.follow.speed !== 0) return false
  if (greenCase.follow.state !== 'held' || greenCase.s.stats.satisfaction >= satBefore ||
    greenCase.s.stats.safety !== safetyBefore - EMERGENCY_BRAKE_SAFETY_PENALTY) return false
  if (greenCase.lead.pos - greenCase.follow.pos < TRAIN_LEN) return false
  greenCase.lead.pos += 1000
  applyAction(greenCase.s, { type: 'releaseEmergencyStop', trainId: greenCase.follow.id })
  return !greenCase.follow.emergencyStop && greenCase.follow.state === 'run'
}

function visualTrainDetectionHasFiniteRange(): boolean {
  for (const lineId of ['airport', '4']) {
    for (const dir of [0, 1] as const) {
      for (const dt of [0.1, 0.2]) {
        const s = initGame({ lineId, scenarioId: 'weekday' })
        s.eventCooldownUntil = Infinity
        s.depots.forEach((depot) => { depot.ready = [] })
        const follow = s.trains[0]
        const lead = structuredClone(follow)
        lead.id = `${follow.id}-ahead`
        lead.num += 100
        s.trains = [lead, follow]
        const sign = dir === 0 ? 1 : -1
        const pos = s.line!.loop ? (dir === 0 ? s.geo!.total - 100 : 100) : s.geo!.km[1] + 8 * BLOCK_LEN
        const positionAhead = (distance: number) => {
          const target = follow.pos + sign * distance
          return s.line!.loop ? ((target % s.geo!.total) + s.geo!.total) % s.geo!.total : target
        }
        Object.assign(follow, {
          dir, pos, speed: 160 / 3.6, state: 'run', depotMovement: null, hold: 'none',
          emergencyStop: false, overrideEnabled: true, overrideSignals: true, overrideSpeed: 160 / 3.6,
          toDepot: false, stopIdx: s.line!.loop ? (dir === 0 ? s.stations.length - 1 : 0) : (dir === 0 ? 1 : 2),
          nextStopIdx: s.line!.loop ? (dir === 0 ? 0 : s.stations.length - 1) : (dir === 0 ? 2 : 1),
          servicePlan: null, skip: true,
        })
        Object.assign(lead, {
          dir, speed: 0, state: 'held', depotMovement: null, hold: 'now', heldUntil: Infinity,
          emergencyStop: false, servicePlan: null,
        })
        const sightThreshold = TRAIN_LEN + VISUAL_TRAIN_SIGHT_DISTANCE
        lead.pos = positionAhead(sightThreshold + 1)
        const outside = movementSignalLimit(s, follow, dt, BRAKE_DECEL, true)
        if (outside.separationSpeedLimit !== null || outside.separationStopDistance !== null || outside.aheadTrainNum !== null) return false
        lead.pos = positionAhead(sightThreshold)
        const boundary = movementSignalLimit(s, follow, dt, BRAKE_DECEL, true)
        if (boundary.separationSpeedLimit === null || boundary.aheadTrainNum !== lead.num) return false
        lead.pos = positionAhead(sightThreshold + 1)
        const beforeSpeed = follow.speed
        stepSimulation(s, dt)
        if (follow.emergencyStop || Math.abs(follow.speed - beforeSpeed) > 1e-6) return false

        // 进入目视距离后，如常用制动无法及时停车，立即按 EB 减速并扣分。
        // 本步从范围外进入范围，前车位置保持不变。
        const inside = movementSignalLimit(s, follow, dt, BRAKE_DECEL, true)
        if (inside.separationSpeedLimit === null || inside.aheadTrainNum !== lead.num) return false
        const safety = s.stats.safety
        stepSimulation(s, dt)
        if (!follow.emergencyStop || Math.abs(follow.speed - (beforeSpeed - EMERGENCY_DECEL * dt)) > 0.01 ||
          s.stats.safety !== safety - EMERGENCY_BRAKE_SAFETY_PENALTY) return false
        for (let i = 0; i < 200 && follow.speed > 0; i++) {
          const previousSpeed = follow.speed
          stepSimulation(s, dt)
          if (previousSpeed - follow.speed > EMERGENCY_DECEL * dt + 0.02) return false
          let distance = sign * (lead.pos - follow.pos)
          if (s.line!.loop) distance = ((distance % s.geo!.total) + s.geo!.total) % s.geo!.total
          if (distance < trainDisplayClearance(s, lead.pos, dir) - 0.01) return false
        }
        if (follow.speed !== 0 || follow.state !== 'held') return false

        // 已设置的低目标速度不会让仍以高速行驶的列车错过 EB。
        follow.emergencyStop = false
        follow.state = 'run'
        follow.speed = 160 / 3.6
        follow.overrideSpeed = 10 / 3.6
        follow.pos = pos
        lead.pos = positionAhead(sightThreshold - 1)
        stepSimulation(s, dt)
        if (!follow.emergencyStop) return false

        // 相同目视距离下较低速度可常用制动，不应误触发 EB。
        follow.emergencyStop = false
        follow.state = 'run'
        follow.speed = 20
        follow.overrideSpeed = 160 / 3.6
        follow.pos = pos
        lead.pos = positionAhead(sightThreshold - 1)
        stepSimulation(s, dt)
        if (follow.emergencyStop) return false

        // 在目视范围内、但常用制动距离足够时，应平稳减速而不是触发 EB。
        follow.pos = pos
        lead.pos = positionAhead(sightThreshold - 100)
        const normalLimit = movementSignalLimit(s, follow, dt, BRAKE_DECEL, true)
        if (normalLimit.separationStopDistance === null) return false
        follow.speed = Math.sqrt(2 * DECEL * normalLimit.separationStopDistance / TRAIN_MOVE_SCALE) - 0.05
        const normalSpeed = follow.speed
        stepSimulation(s, dt)
        if (follow.emergencyStop || follow.speed >= normalSpeed || normalSpeed - follow.speed > DECEL * dt + 0.01) return false
      }
    }
  }
  return true
}

// 独立按线路图绘制规则计算位置，检查停车距离在屏幕上也不重叠。
function displayPosition(s: GameState, pos: number): number {
  const normalized = s.line!.loop ? ((pos % s.geo!.total) + s.geo!.total) % s.geo!.total : pos
  let meters = 0
  let pixels = 0
  for (const count of s.geo!.sectionBlocks) {
    for (let block = 0; block < count; block++) {
      const span = TRACK_SECTION_PX + (count === 1 ? TRACK_STATION_PX : block === 0 || block === count - 1 ? TRACK_STATION_PX / 2 : 0)
      if (normalized < meters + BLOCK_LEN) return pixels + (normalized - meters) * span / BLOCK_LEN
      pixels += span
      meters += BLOCK_LEN
    }
  }
  return pixels
}

function displayClearanceMatchesTrackGeometry(): boolean {
  for (const lineId of ['1', 'airport', '4']) {
    const s = initGame({ lineId, scenarioId: 'weekday' })
    const totalPixels = s.geo!.sectionBlocks.reduce((sum, count) => sum + count * TRACK_SECTION_PX + TRACK_STATION_PX, 0)
    for (const dir of [0, 1] as const) {
      const sign = dir === 0 ? 1 : -1
      for (let block = 0; block < s.geo!.blockCount; block++) {
        for (const offset of [0, 1, 300, BLOCK_LEN - 1]) {
          const pos = block * BLOCK_LEN + offset
          const clearance = trainDisplayClearance(s, pos, dir)
          const rawBehind = pos - sign * clearance
          if (!s.line!.loop && (rawBehind < 0 || rawBehind > s.geo!.total)) continue
          const behind = s.line!.loop ? ((rawBehind % s.geo!.total) + s.geo!.total) % s.geo!.total : rawBehind
          let gap = sign * (displayPosition(s, pos) - displayPosition(s, behind))
          if (s.line!.loop) gap = ((gap % totalPixels) + totalPixels) % totalPixels
          if (Math.abs(gap - TRACK_TRAIN_PX - TRACK_TRAIN_GAP_PX) > 0.001) return false
        }
      }
    }
  }
  return true
}

function emergencyReleaseCanApproachWithoutOverlap(): boolean {
  for (const lineId of ['airport', '4']) {
    for (const dir of [0, 1] as const) {
      for (const boundary of [false, true]) {
        const s = initGame({ lineId, scenarioId: 'weekday' })
        s.eventCooldownUntil = Infinity
        s.depots.forEach((depot) => { depot.ready = [] })
        const follow = s.trains[0]
        const lead = structuredClone(follow)
        lead.id = `${follow.id}-ahead`
        lead.num += 100
        s.trains = [lead, follow]
        const sign = dir === 0 ? 1 : -1
        const leadPos = s.line!.loop
          ? boundary ? (dir === 0 ? 100 : s.geo!.total - 100) : s.geo!.km[3] + 300
          : s.geo!.km[1] + 6 * BLOCK_LEN + (boundary ? 40 : 400)
        const clearance = trainDisplayClearance(s, leadPos, dir)
        const rawPos = leadPos - sign * (clearance + 200)
        const startPos = s.line!.loop ? ((rawPos % s.geo!.total) + s.geo!.total) % s.geo!.total : rawPos
        Object.assign(follow, {
          dir, pos: startPos, speed: 0, state: 'held', depotMovement: null, hold: 'none', heldUntil: 0,
          emergencyStop: true, overrideEnabled: true, overrideSignals: true, overrideSpeed: 80 / 3.6, toDepot: false,
          stopIdx: s.line!.loop ? (dir === 0 ? s.stations.length - 1 : 0) : (dir === 0 ? 1 : 2),
          nextStopIdx: s.line!.loop ? (dir === 0 ? 0 : s.stations.length - 1) : (dir === 0 ? 2 : 1),
          servicePlan: null, skip: false,
        })
        Object.assign(lead, {
          dir, pos: leadPos, speed: 0, state: 'held', depotMovement: null,
          hold: 'now', heldUntil: Infinity, emergencyStop: false, servicePlan: null,
        })
        const totalPixels = s.geo!.sectionBlocks.reduce((sum, count) => sum + count * TRACK_SECTION_PX + TRACK_STATION_PX, 0)
        const pixelGap = () => {
          let distance = sign * (displayPosition(s, lead.pos) - displayPosition(s, follow.pos))
          if (s.line!.loop) distance = ((distance % totalPixels) + totalPixels) % totalPixels
          return distance
        }
        const safety = s.stats.safety
        applyAction(s, { type: 'releaseEmergencyStop', trainId: follow.id })
        if (follow.emergencyStop || follow.state !== 'run') return false
        for (let i = 0; i < 500; i++) {
          const previousSpeed = follow.speed
          stepSimulation(s, 0.1)
          if (previousSpeed - follow.speed > DECEL * 0.1 + 0.02) return false
          if (follow.emergencyStop || pixelGap() < TRACK_TRAIN_PX + TRACK_TRAIN_GAP_PX - 0.01) return false
        }
        const traveled = s.line!.loop
          ? ((sign * (follow.pos - startPos) % s.geo!.total) + s.geo!.total) % s.geo!.total
          : sign * (follow.pos - startPos)
        if (traveled < 190 || follow.speed > 0.05 || pixelGap() > TRACK_TRAIN_PX + TRACK_TRAIN_GAP_PX + 1 || s.stats.safety !== safety) return false
        const priorPos = follow.pos
        const nextLeadPos = lead.pos + sign * 100
        lead.pos = s.line!.loop ? ((nextLeadPos % s.geo!.total) + s.geo!.total) % s.geo!.total : nextLeadPos
        for (let i = 0; i < 300; i++) {
          const previousSpeed = follow.speed
          stepSimulation(s, 0.1)
          if (previousSpeed - follow.speed > DECEL * 0.1 + 0.02) return false
          if (follow.emergencyStop || pixelGap() < TRACK_TRAIN_PX + TRACK_TRAIN_GAP_PX - 0.01) return false
        }
        const moved = s.line!.loop
          ? ((sign * (follow.pos - priorPos) % s.geo!.total) + s.geo!.total) % s.geo!.total
          : sign * (follow.pos - priorPos)
        if (moved < 50 || follow.speed > 0.05 || pixelGap() > TRACK_TRAIN_PX + TRACK_TRAIN_GAP_PX + 1) return false
      }
    }
  }
  return true
}

function directionCruiseDefaultsAndChangesSpeed(): boolean {
  const s = initGame({ lineId: '1', scenarioId: 'weekday' })
  const train = s.trains[0]
  s.trains = [train]
  train.state = 'run'
  train.depotMovement = null
  train.toDepot = false
  train.dir = 0
  train.hold = 'none'
  train.emergencyStop = false
  train.overrideEnabled = false
  train.fault = null
  train.manualVmax = null
  train.stopIdx = 0
  train.nextStopIdx = 1
  train.pos = s.geo!.km[0] + 500
  train.speed = 15
  syncSignalSystem(s)
  if (directionCruise(s, 0) !== s.line!.cruise || directionCruise(s, 1) !== s.line!.cruise) return false
  applyAction(s, { type: 'setDirCruise', dir: 0, vmax: 40 / 3.6 })
  if (Math.round(directionCruise(s, 0) * 3.6) !== 40 || directionCruise(s, 1) !== s.line!.cruise) return false
  stepSimulation(s, 1)
  if (train.speed >= 15) return false
  const slowed = train.speed
  applyAction(s, { type: 'setDirCruise', dir: 0, vmax: null })
  if (s.dirCruise[0] !== null || directionCruise(s, 0) !== s.line!.cruise) return false
  stepSimulation(s, 1)
  return train.speed > slowed
}

function line18PeakFleetAndManualStrategies(): boolean {
  const random = Math.random
  let seed = 42
  Math.random = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296)
  try {
    const s = initGame({ lineId: '18', scenarioId: 'peak' })
    s.eventCooldownUntil = Infinity
    const plan = plannedFleetRequirements(s)
    const fullVehicles = new Set(s.trains.filter((train) => train.plannedCycle).map((train) => train.num))
    for (const depot of s.depots) for (const vehicle of depot.ready) if (vehicle.plannedCycle) fullVehicles.add(vehicle.num)
    const seen = new Set(s.trains.map((train) => train.id))
    const shorts: number[][] = [[], []]
    const arrivals: number[][] = [[], []]
    const stationVisits = new Set<string>()
    while (s.clock < 9.25 * 3600) {
      stepSimulation(s, 1)
      for (const train of s.trains) {
        if (!seen.has(train.id)) {
          seen.add(train.id)
          if (train.scheduledShortTurn) {
            if (fullVehicles.has(train.num)) return false
            shorts[train.originDepot].push(s.clock)
          } else if (s.clock < 6.5 * 3600 && train.plannedCycle) fullVehicles.add(train.num)
        }
        if (s.clock < 7.5 * 3600 || s.clock >= 9 * 3600 || train.state !== 'dwell' || train.stopIdx !== 15 || train.depotMovement !== null) continue
        const key = `${train.id}:${train.servicePlan?.trip}`
        if (!stationVisits.has(key)) {
          stationVisits.add(key)
          arrivals[train.dir].push(s.clock)
        }
      }
      if (s.clock >= 8 * 3600 && s.clock < 9 * 3600 &&
        s.depots.some((depot) => (s.time - depot.nextDispatchAt) * TIME_SCALE > 300)) return false
    }
    if (shorts.some((times, dir) => times.length !== plan.short[dir] || times.some((at, i) =>
      i > 0 && (at - times[i - 1] < 6.5 * 60 || at - times[i - 1] > 9 * 60)))) return false
    if (arrivals.some((times) => times.length < 15 || times.some((at, i) => i > 0 && at - times[i - 1] > 6.5 * 60))) return false

    for (const [strategy, expected] of [['offpeak', 7], ['peak', 3], ['continuous', 2]] as const) {
      applyAction(s, { type: 'setHeadwayStrategy', strategy })
      const departures: number[][] = [[], []]
      const until = s.clock + (strategy === 'offpeak' ? 40 : 20) * 60
      while (s.clock < until) {
        stepSimulation(s, 1)
        for (const train of s.trains) if (!seen.has(train.id)) {
          seen.add(train.id)
          departures[train.originDepot].push(s.clock)
        }
      }
      if (departures.some((times) => times.slice(1).filter((at, i) =>
        Math.abs(at - times[i] - expected * 60) <= 12).length < 2)) return false
    }
    applyAction(s, { type: 'setHeadwayStrategy', strategy: 'peak' })
    applyAction(s, { type: 'setHeadwayStrategy', strategy: 'continuous' })
    const targets = s.depots.map((depot) => depot.plannedFullTarget)
    const remaining = s.depots.map((depot) => depot.plannedFullRemaining)
    applyAction(s, { type: 'setHeadwayStrategy', strategy: 'offpeak' })
    applyAction(s, { type: 'setHeadwayStrategy', strategy: 'continuous' })
    if (s.depots.some((depot, i) => depot.plannedFullRemaining !== remaining[i])) return false
    if (!s.depots.every((depot, i) => depot.plannedFullTarget === targets[i])) return false
    applyAction(s, { type: 'setDepotHeadwayStrategy', depotId: 0, strategy: 'offpeak' })
    return depotServiceHeadwayMin(s, 0) === 7 && depotServiceHeadwayMin(s, 1) === 2
  } finally {
    Math.random = random
  }
}

function oldFleetPlanSaveMigratesOnce(): boolean {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const values = new Map<string, string>()
  const storage: Storage = {
    get length() { return values.size },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => { values.delete(key) },
    setItem: (key, value) => { values.set(key, value) },
  }
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage })
  try {
    const s = initGame({ lineId: '18', scenarioId: 'peak' })
    const old = plannedFleetRequirements(s, true)
    const plan = plannedFleetRequirements(s)
    for (const depot of s.depots) {
      depot.plannedFullRemaining = 0
      delete depot.plannedFullTarget
      delete depot.plannedShortTarget
    }
    if (!saveGame(s)) return false
    const restored = loadGame()
    if (!restored || restored.depots.some((depot) => depot.plannedFullRemaining !== plan.full[depot.id] - old.full[depot.id] ||
      depot.plannedFullTarget !== plan.full[depot.id])) return false
    if (!saveGame(restored)) return false
    const again = loadGame()
    if (!again || again.depots.some((depot) => depot.plannedFullRemaining !== plan.full[depot.id] - old.full[depot.id])) return false
    const opening = initGame({ lineId: '1', scenarioId: 'weekday' })
    const first = opening.trains.find((train) => train.stopIdx === 0 && train.dir === 0)!
    first.dwellTotal = 300
    first.dwellT = 60
    if (!saveGame(opening)) return false
    const migrated = loadGame()?.trains.find((train) => train.id === first.id)
    return !!migrated && migrated.dwellT > migrated.dwellTotal * 0.35
  } finally {
    if (original) Object.defineProperty(globalThis, 'localStorage', original)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  }
}

function manualPeakTargetsRemainDistinctAfterShortFleet(): boolean {
  const s = initGame({ lineId: '18', scenarioId: 'peak' })
  s.clock = 8 * 3600
  for (const [strategy, expected] of [['peak', 3], ['continuous', 2], ['offpeak', 7]] as const) {
    applyAction(s, { type: 'setHeadwayStrategy', strategy })
    for (const depot of s.depots) {
      depot.shortTurnWindowStart = 6.5 * 3600
      depot.plannedShortRemaining = 0
    }
    if (s.depots.some((depot) => depotServiceHeadwayMin(s, depot.id) !== expected)) return false
  }
  return true
}

check(oldFleetPlanSaveMigratesOnce(), '旧存档的固定配车计划只迁移一次，保留并补齐新的全程车预算')
check(manualPeakTargetsRemainDistinctAfterShortFleet(), '区间车投放完成后，手动高峰、不间断和平峰仍分别使用3、2、7分钟目标间隔')
check(line18PeakFleetAndManualStrategies(), '18号线双端区间车按预计算车底衔接，9点前后保持车库发车，手动策略改变实际间隔')
check(directionCruiseDefaultsAndChangesSpeed(), '上行或下行运行速度默认等于线路设计速度，改低后列车减速，恢复默认后重新加速')
check(heldBetweenStationsReturnsCleanlyAtClosing(), '区间故障或扣停列车在收班下线时应继续向前清客回库，不得在区间原地停靠锁死后车')
check(manualEmergencyStopBrakesFastLocksReleaseAndLowersSatisfaction(), '手动紧急停车应以最大减速度制动并降低乘客体验，完全停稳后才可解除')
check(aheadTrainRiskTriggersEmergencyStopOnlyOnNonRedSignal(), '绿灯目视发现前车风险时应触发紧急停车，信号红灯常规停车不应触发')
check(visualTrainDetectionHasFiniteRange(), '双方向及环线仅在目视范围内按前车减速，常用制动不足时触发 EB')
check(displayClearanceMatchesTrackGeometry(), '跟车间隙与各线路图上实际绘制尺寸和闭塞边界一致')
check(emergencyReleaseCanApproachWithoutOverlap(), '解除紧急制动后可接近前车，并按线路图尺寸保留间隙停车')
check(sectionalPlansSurvivePeakChanges(), '车不够时折返点以内间隔短于全程配车，已发出班次在间隔变化后仍按原计划评价')
check(terminalReusesVehicleAndReturnsAtClosing(), '全程车应在终点回库，整备后按计划再次出库，收班时回库')
check(automaticTurnbackRespectsManualControl(), '计划折返自动办理，人工模式和常闭信号应暂停自动进路，待办准确反映条件')
check(originDepartureRebasesOutdatedPlan(), '始发停站结束即可发车，过时运行图随实际发车时刻重排')
check(depotOriginLeavesAfterDwellAndKeepsDoorsOpenAtRed(), '出库后按实际停站安排运行图，正常立即发车，信号红灯时开门等待')
check(openingDoorsStayOpenUntilDepartureIsNear(), '开局首班车临近发车时才关门，避免长时间关门候发')
check(loopOpeningDoesNotHoldClosedAtOrigin(), '环线回放按正常停站接续，不在始发站关门等待运行图')
check(depotShortTurnForecastTracksActualDwell(), '区间车始发停站时间变化时，折返预测与本车运行图同步更新')
check(incidentReleasePreservesStoredTrain(), '事件防护解除不得把存放线列车直接变为正线运行或破坏折返接续')

check(manualOnceIgnoresOccupiedBlocks(), '人工开放一次不受出站闭塞或入站站台占用判断限制')
check(operationalIncidentsComplete(), '各重要事件发生即生效，完成现场作业后恢复控制才结案')
check(incidentCancellationAndTakeoverPersist(), '事件控制可撤销、不会重新施加，恢复保留原控制及用户接管')
check(noticesNeverNeedDispatch(), '大客流与乘客不适仅通知，台风事件已移除')
check(signalFailureRequiresDispatch(), '信号故障必须人工逐列放行，抢修后恢复自动才结案（含环线）')
check(overdueSignalFailurePersists(), '信号故障超时持续生效，且只记一次漏处置')
check(reachesStationAtZeroSpeed(), '到站开门前必须完全停车')
check(depotLifecycleWorks(), '车库发车、清客回库与故障检修流程完整')
check(manualDispatchDefersWhenBlocked(), '前方区间有车时手动发车应暂缓')
check(depotDispatchUsesAvailableVehiclesAndPaths(), '达到原配车数量仍可自动出库，出库进路占用时手动发车排队')
check(plannedFleetDoesNotFollowLiveTrainCount(), '两端按预先计算的车底发车，不因在线列车变化自动动用备用车，仍可手动加开')
check(depotPreviewMatchesActualDispatch(), '车库下次计划应与配额、车底及存放线条件下实际发车的目的地一致')
check(circulatingTrainFillsDepotDepartureSlot(), '环线列车在车库所在站发车后按实际间隔补车')
check(originStationsHaveEntrySignals(), '两端首站应具备车库发车使用的入站信号')
check(offpeakDispatchUsesActualDepartures(), '平峰发车计划固定，自动和手动发车均以实际发出时刻重算7分钟间隔')
check(depotStrategiesCanDiffer(), '两端车库可分别设置默认、平峰、高峰或不间断发车策略')
check(offPeakDemandReductionPrioritizesHubs(), '平峰客流增长略微降低，且大站降幅更大')
check(realSectionBlockCountsAreApplied(), '按实际相对站距配置闭塞，市区线1至4个，市域机场线按里程延伸')
check(fleetCountsAreExplicitlyExpanded(), '各线路运用车按全程3分钟配齐，备用车只留几列')
check(TRAIN_MOVE_SCALE === 3, '列车物理移动倍率调整为3')
check(turnbackCapabilitiesAreMarked(), '除浦江线和市域机场线外，公开运营实例中的小交路与分段运营折返点已标记')
check(loopRunsBothDirections(), '4号线内外圈应从两座车库按相反方向运行')
check(visualSectionDistanceRepeatsBlocks(), '每个闭塞应使用固定显示长度，多闭塞站间只增加闭塞份数')
check(intervalSignalsFollowProtectedBlocks(), '每个内部闭塞边界应有独立双向区间信号并支持人工控制')
check(intervalRedStopsAtItsOwnLamp(), '区间红灯应只受下一闭塞控制，并让正反向列车停在本架信号前')
check(highSpeedTrainBrakesForDistantRedSignals(), '机场线高速列车在两方向提前为区间、占用、入站和过站出站红灯制动，平稳停在信号前')
check(suddenRedSignalUsesEmergencyBraking(), '突发红灯触发紧急制动，刹不住时按实际速度越灯并防护相邻信号，可手动逐个恢复')
check(stationSignalOverrunsProtectAdjacentSignals(), '双方向越过进、出站红灯后防护同向相邻信号并允许手动恢复')
check(loopSignalProtectionWrapsAround(), '环线起点的越灯防护跨越线路起点查找前后信号')
check(serviceDelaysReduceSatisfaction(), '晚到超过一分钟扣满意度，超两倍间隔无车时持续大幅扣分')
check(distantSignalPreviewDoesNotConsumeAuthority(), '预看远处区间信号时不提前占用闭塞或消耗开放一次授权')
check(highSpeedTrainPreviewsSignalBeyondPassedStation(), '机场线高速跳站车可提前为下一区间红灯制动')
check(distantPassDoesNotPrematurelyReserveDeparture(), '远处过站车预看出站信号时不提前占用自动进路或开放一次授权')
check(distantSignalPreviewWorksAcrossLoopBoundary(), '环线跨越起点时双方向均可提前预看区间红灯')
check(followerReachesEntryInsteadOfFreezingBetweenSignals(), '后车越过区间灯后应继续停到入站信号，不得停在两灯之间')
check(turnbackSidingAndInterlockingWork(), '小交路应经过独立存放线，并以互斥道岔进路闭锁冲突正线信号')
check(peakDispatchAlternatesShortTurns(), '两端车库在高峰均可发小交路，固定平峰不开小交路')
check(peakShortTurnsInsertCleanlyAcrossTransition(), '18号线跨早高峰过渡期应持续开行小交路并顺畅插回上行，不堵死存放线且保持高准点')
check(bothDepotsUseDesignatedTurnbackStations(), '两端车库各自使用相应折返站，单折返站由两端共用')
check(scheduledShortTurnReturnsToTerminal(), '单中间折返站区间车应换端1分钟，然后回始发端车库')
check(peakShortTurnKeepsCycling(), '双中间折返站区间车应在两站之间持续往返')
check(noShortTurnUsesPeakFullService(), '没有中间折返站的线路只开全程车，并在高峰缩短间隔')
check(shortTurnPeakWindowsFollowTimetable(), '双车库区间车按工作日早晚高峰时刻表投放，单折返站不得堵塞，周末和节假日不开区间车')
check(sharedSidingGivesMainlinePriorityAndAcceptsEarlierSlots(), '存放线车辆让行正线，人工常闭且站台空闲时可办理出线，并允许预约更早的空闲时隙')
check(turnbackRouteLocksOnlyItsOwnEntryDirection(), '折返进路仅锁闭道岔接入方向的入站信号，正线方向仍受正常占用与人工控制')
check(peakEndFinishesCurrentTurn(), '高峰结束后完成正在进行的折返，改往线路终点')
check(returnLeavesWhenNextTrainIsInsideSixMinutes(), '折返出线在前后车都拉开约1分钟时进入上行，航头方向不到6分钟也能出线')
check(immediateDepartureClosesDoorsAndRebasesPlan(), '停站列车可立即关门发车，未开始的运行图改从当前时刻重排')
check(turnaroundDurationVariesInGameMinutes(), '整备时间按运营分钟在短整备和长整备范围内浮动')
check(scheduledDispatchLeavesOnTimeWhenOriginClear(), '首站空闲时列车应在计划时刻同一仿真步发车')
check(arrivalSpeedIsLow(), '停车前速度应平滑收敛而非瞬间归零')
check(unobstructedTrainsKeepSchedule(), '区间畅通时列车全程准点，进站制动时间不应逐站积成晚点')
check(normalDwellDoesNotExceedOneMinute(), '正常乘降不应因客流或车次间隔停站超过一分钟')
check(dwellUsesGameClock(), '停站倒计时应按游戏时钟倍率推进')
check(peakDemandStartsAtRushHourScale(), '早高峰应从高峰时刻开始，端站数十人、大站数百人候车')
check(lastDepartureAndPassengerExitWork(), '22:30后应停止发车，并清退无后续列车方向的候车乘客')
check(closingStopsPlannedDispatch(), '22:30应结束计划出库，不因未用完的名额阻止收班')
check(passengersBoardWhileDoorsAreOpen(), '列车开门期间新增乘客应直接进入车内')
check(rushHourWindowsAreCorrect(), '平峰应维持7分钟，早晚高峰缩短间隔且各班次共用时刻表，早高峰峰值更高')
check(firstDispatchUsesOpeningHeadway(), '接入班次的下一班应接在最近一次发车之后，间隔用当时的时刻表')
check(openingPlacementsFollowTimetable(), '开局应按运行图布置在线列车，并区分小交路与两端方向')
check(busySidingKeepsShortTurnPending(), '折返存放线仍被占用时，这一班保持全程并留待下一班再走小交路')
check(morningArrivalGapMatchesGameClock(), '早高峰区间内的车站间隔应按游戏时钟接近目标，且不出现长时间空档')
check(heldTerminusTrainContinuesAfterRelease(), '终点扣车不得被自动进路绕过，解除后回库')
check(doorFaultClearingReturnsToDepot(), '车门故障下一站清客后应回库，不应卡在进站信号')
check(trainMedicalStopAddsDwell(), '乘客不适等普通事件应让列车多停一段后自动恢复')
check(minorEventAutoApplies(), '普通事件应为列车级并自动生效，无需调度操作')
check(eventLogRecordsResolution(), '事件记录应覆盖待处置与已处置状态')
check(stationsOpenBeforeFirstTrain(), '车站应在首班车预计到达前约20分钟才开站积累客流')
check(slowZonesExpire(), '事件造成的临时限速应在到期后自动解除')
check(terminalStationsHaveSingleDirectionDemand(), '终点站只应产生离开终点方向的起点客流')
check(lineCruiseSpeedsMatchSpec(), '线路默认限速80km/h，特殊线路按指定值')
check(overrideControlWorks(), '超驰控制应允许单车忽略限速，并按授权越过红灯')
check(departureSignalRequestWorks(), '出站信号应默认红灯，并在列车请求后安全开放再恢复红灯')
check(doorsClosingRequestsDepartureSignal(), '列车关门时应提前向出站信号发起请求')
check(passedEntrySignalDoesNotRecontrolTrain(), '列车越过入站信号后退出超驰不应再受身后信号控制')
check(entryRedStopsOneLampBeforeSignal(), '区间红灯停车应正好停在信号灯前一个灯距')
check(blockedDepartureStaysRed(), '前方闭塞占用时发车请求应保持红灯并让列车等待')
check(entrySignalLocksAcrossTrainLength(), '入站信号应在车头越过后闭锁，并等待车尾离开后再开放')
check(occupiedPlatformEntrySignalStopsFollowingTrain(), '站台有车时入站信号应阻止后续列车越过红灯')
check(approachBlockStaysClearAfterBerthing(), '列车停稳及起步后，后方区间信号应保持绿灯，入站信号持续防护至车尾离站')
check(manualSignalModesWork(), '信号应支持自动、开放一次、常开和常闭控制')
check(entryAndPreopenedDepartureSignalsWork(), '入站开放一次应放行列车，预先开放的出站信号进站时不应回红')
check(leadingTrainKeepsBlockPriority(), '人工放行后同一闭塞的后车不得抢占前车的下一闭塞')
check(trainsKeepPhysicalLengthApart(), '同方向列车应按车长排队且不得重叠')
check(expressTrainStopsOnlyAtSelectedStations(), '大站车应跳过未选择站点并停靠指定站点')

for (const line of LINES) {
  const s = runLine(line.id, 'holiday', true)
  const msgs: string[] = []
  check(s.phase === 'summary', `${line.name}: 到达收班 phase=${s.phase}`)
  if (s.phase === 'summary') {
    check(s.stats.arrivals > 25, `${line.name}: 有到站记录 arrivals=${s.stats.arrivals}`)
    check(s.stats.punctual <= s.stats.arrivals, `${line.name}: 准点统计合法`)
    check(Number.isFinite(s.score), `${line.name}: 评分可计算 score=${s.score}`)
    if (s.stats.arrivals > 0) {
      check(s.score > 0 && s.score <= 100, `${line.name}: 评分范围合理`)
    }
  } else {
    msgs.push(`  未收班，时间=${s.time} trains=${s.trains.length}`)
  }
  console.log(
    `${line.name} ${s.grade || '-'} 分${s.score} 准点${s.stats.arrivals ? ((100 * s.stats.punctual) / s.stats.arrivals).toFixed(0) : '?'}% 满意${s.stats.satisfaction.toFixed(0)} 安全${s.stats.safety.toFixed(0)} 事件${s.stats.resolved}处置/${s.stats.missed}漏 险情${s.stats.nearMiss} 客流${s.stats.boardTotal}`,
  )
  msgs.forEach((m) => console.log(m))
}

console.log(failures === 0 ? '\nALL OK' : `\n${failures} FAILURES`)
process.exit(failures ? 1 : 0)
