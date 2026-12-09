import { LINE_MAP } from './data'
import { peakWindowAt, SCENARIOS } from './scenarios'
import { EVENT_DEFS } from './events'
import { initializeIncident } from './incidents'
import { TIME_SCALE } from './constants'
import { buildGeo, retireAtTerminal } from './engine'
import { createSignalSystem, syncSignalSystem } from './signals'
import { createTurnbackFacilities } from './turnbacks'
import { assignServicePlan, plannedFleetRequirements, stationDwellSeconds } from './servicePlan'
import type { GameState } from './types'

const SAVE_KEY = 'metro-scheduling.save.v1'

export function saveGame(state: GameState): boolean {
  try {
    if (state.phase === 'home') localStorage.removeItem(SAVE_KEY)
    else {
      // JSON 默认会把 Infinity 写成 null；无限期扣停必须保留原值。
      const text = JSON.stringify({ version: 1, state }, (_key, value) =>
        value === Infinity ? { infinite: true } : value,
      )
      localStorage.setItem(SAVE_KEY, text)
    }
    return true
  } catch {
    return false
  }
}

export function loadGame(): GameState | null {
  try {
    const text = localStorage.getItem(SAVE_KEY)
    if (!text) return null
    const saved = JSON.parse(text, (_key, value) =>
      value && typeof value === 'object' && value.infinite === true ? Infinity : value,
    )
    const s = saved.state as GameState
    if (saved.version !== 1 || !s || !s.cfg) return null
    const line = LINE_MAP.get(s.cfg.lineId)
    if (
      !line || !SCENARIOS.some((scenario) => scenario.id === s.cfg!.scenarioId) ||
      !['playing', 'summary'].includes(s.phase) || ![1, 5, 15].includes(s.speed) ||
      !Number.isFinite(s.time) || !Number.isFinite(s.clock) ||
      !s.geo || s.geo.km.length !== line.stations.length ||
      !Array.isArray(s.stations) || s.stations.length !== line.stations.length ||
      !s.stations.every((station) => station.wait.length === 2 && station.queuedWaitMinutes.length === 2) ||
      !Array.isArray(s.trains) || !s.trains.every((train) => Number.isFinite(train.boardingCredit)) ||
      !Array.isArray(s.depots) || s.depots.length !== 2 ||
      !s.signals || !s.stats || !Array.isArray(s.events) || !Array.isArray(s.log)
    ) return null
    s.line = line
    const configuredFleetTotal = line.fleet.service + line.fleet.reserve
    const vehicleNumbers = [
      ...s.trains.map((train) => train.num),
      ...s.depots.flatMap((depot) => [
        ...depot.ready.map((vehicle) => vehicle.num),
        ...depot.repairs.map((vehicle) => vehicle.num),
      ]),
    ]
    const missingVehicles = Math.max(0, configuredFleetTotal - vehicleNumbers.length)
    let nextVehicleNumber = Math.max(0, ...vehicleNumbers) + 1
    for (let index = 0; index < missingVehicles; index++) {
      s.depots[index % 2].ready.push({ num: nextVehicleNumber++ })
    }
    s.fleet.max = line.fleet.service
    s.fleet.spare = s.depots.reduce(
      (total, depot) => total + depot.ready.filter((vehicle) => (vehicle.readyAt ?? 0) <= s.time).length,
      0,
    )
    const newGeo = buildGeo(line.id)
    if (
      !Array.isArray(s.geo.sectionBlocks) ||
      s.geo.total !== newGeo.total ||
      s.geo.sectionBlocks.some((count, index) => count !== newGeo.sectionBlocks[index])
    ) {
      const oldGeo = s.geo
      const sectionCount = line.loop ? line.stations.length : line.stations.length - 1
      const convertPosition = (position: number) => {
        if (!line.loop && position < 0) {
          return position * ((newGeo.km[1] - newGeo.km[0]) / (oldGeo.km[1] - oldGeo.km[0]))
        }
        if (!line.loop && position > oldGeo.total) {
          const oldTail = oldGeo.km.at(-1)! - oldGeo.km.at(-2)!
          const newTail = newGeo.km.at(-1)! - newGeo.km.at(-2)!
          return newGeo.total + (position - oldGeo.total) * (newTail / oldTail)
        }
        let section = sectionCount - 1
        for (let index = 0; index < sectionCount; index++) {
          const end = index === line.stations.length - 1 ? oldGeo.total : oldGeo.km[index + 1]
          if (position < end) { section = index; break }
        }
        const oldStart = oldGeo.km[section]
        const oldEnd = section === line.stations.length - 1 ? oldGeo.total : oldGeo.km[section + 1]
        const newStart = newGeo.km[section]
        const newEnd = section === line.stations.length - 1 ? newGeo.total : newGeo.km[section + 1]
        const fraction = Math.max(0, Math.min(1, (position - oldStart) / (oldEnd - oldStart)))
        return newStart + fraction * (newEnd - newStart)
      }
      s.trains.forEach((train) => { train.pos = convertPosition(train.pos) })
      s.slowZones.forEach((zone) => {
        zone.a = convertPosition(zone.a)
        zone.b = convertPosition(zone.b)
      })
      const oldSignals = s.signals
      s.geo = newGeo
      s.signals = createSignalSystem(newGeo, line.stations.length, !!line.loop)
      for (const signal of s.signals.departures) {
        const old = oldSignals.departures.find((value) => value.stationIdx === signal.stationIdx && value.dir === signal.dir)
        if (old) Object.assign(signal, old)
      }
      for (const signal of s.signals.entries) {
        const old = oldSignals.entries.find((value) => value.stationIdx === signal.stationIdx && value.dir === signal.dir)
        if (old) Object.assign(signal, old)
      }
      for (const signal of s.signals.blockSignals) {
        const old = oldSignals.blockSignals?.find((value) =>
          value.sectionIdx === signal.sectionIdx &&
          value.boundaryIdx === signal.boundaryIdx &&
          value.dir === signal.dir,
        )
        if (old) Object.assign(signal, old)
      }
    }
    if (!Array.isArray(s.signals.blockSignals)) {
      s.signals.blockSignals = createSignalSystem(newGeo, line.stations.length, !!line.loop).blockSignals
    }
    for (const train of s.trains) {
      train.turnbackAt ??= null
      train.turnbackPhase ??= null
      train.turnbackReadyAt ??= 0
      train.destinationIdx ??= train.turnbackAt ?? (train.dir === 0 ? line.stations.length - 1 : 0)
      train.scheduledShortTurn ??= false
      train.servicePlan ??= null
      train.emergencyStop = Boolean(train.emergencyStop)
      const atTerminal = !line.loop && (train.stopIdx === 0 || train.stopIdx === line.stations.length - 1)
      if (atTerminal && (train.turnbackPhase === 'terminal' || (train.state === 'turnback' && train.turnbackAt === null))) {
        retireAtTerminal(s, train)
      }
      if (!train.servicePlan && !train.toDepot) {
        assignServicePlan(s, train, train.stopIdx, s.clock, line.loop ? 'loop' : train.scheduledShortTurn ? 'short' : 'full')
        train.servicePlan!.started = train.depotMovement !== 'outbound' && train.state !== 'turnback'
      }
      if (train.state === 'dwell' && train.dwellT > 0 && train.servicePlan && !train.servicePlan.started &&
        train.stopIdx === train.servicePlan.originIdx) {
        train.dwellTotal = Math.min(train.dwellTotal, stationDwellSeconds(s, train.stopIdx))
      }
    }
    s.stations.forEach((station) => {
      station.lastPlannedArrival ??= [-1, -1]
      station.lastHeadway ??= [null, null]
    })
    const savedTurnbacks = Array.isArray(s.turnbacks) ? s.turnbacks : []
    s.turnbacks = createTurnbackFacilities(s).map((facility) => {
      const saved = savedTurnbacks.find((value) => value.stationIdx === facility.stationIdx)
      if (saved) {
        facility.controlMode = saved.controlMode ?? facility.controlMode
        facility.sidingBlock = saved.sidingBlock
        facility.route = saved.route
      }
      return facility
    })
    s.depots.forEach((depot) => {
      depot.dispatchStrategy ??= s.headwayStrategy ?? 'default'
      depot.peakShortTurnActive ??= false
      depot.nextDepartureShortTurn ??= false
      depot.shortTurnWindowStart ??= peakWindowAt(s.cfg!.scenarioId, s.clock)?.start ?? null
    })
    if (s.depots.some((depot) => depot.plannedFullRemaining === undefined || depot.plannedShortRemaining === undefined)) {
      // 旧存档只在迁移时按已投入的车底核减计划，之后不再根据在线车辆数补车。
      const plan = plannedFleetRequirements(s)
      for (const train of s.trains) {
        if (!train.toDepot && !train.fault && train.state !== 'out') train.plannedCycle = true
      }
      for (const depot of s.depots) {
        const assigned = s.trains.filter((train) => train.plannedCycle && train.originDepot === depot.id)
        const short = assigned.filter((train) => train.scheduledShortTurn || train.shortTurnCycleTarget != null).length
        depot.plannedFullRemaining = Math.max(0, plan.full[depot.id] - (assigned.length - short))
        depot.plannedShortRemaining = Math.max(0, plan.short[depot.id] - short)
        depot.plannedFullTarget = plan.full[depot.id]
        depot.plannedShortTarget = plan.short[depot.id]
      }
    }
    for (const depot of s.depots) depot.plannedShortNewRemaining ??= depot.plannedShortRemaining ?? 0
    // 从旧版固定配车计划迁移时，只补新旧预计算配额的差额，之后仍不按在线车数追车。
    if (s.depots.some((depot) => depot.plannedFullTarget === undefined || depot.plannedShortTarget === undefined)) {
      const old = plannedFleetRequirements(s, true)
      const plan = plannedFleetRequirements(s)
      for (const depot of s.depots) {
        if (depot.plannedFullTarget === undefined) {
          depot.plannedFullRemaining = (depot.plannedFullRemaining ?? 0) + Math.max(0, plan.full[depot.id] - old.full[depot.id])
          depot.plannedFullTarget = Math.max(plan.full[depot.id], old.full[depot.id])
        }
        if (depot.plannedShortTarget === undefined) {
          const extra = Math.max(0, plan.short[depot.id] - old.short[depot.id])
          depot.plannedShortNewRemaining = (depot.plannedShortNewRemaining ?? 0) + extra
          if (peakWindowAt(s.cfg!.scenarioId, s.clock)) depot.plannedShortRemaining = (depot.plannedShortRemaining ?? 0) + extra
          depot.plannedShortTarget = Math.max(plan.short[depot.id], old.short[depot.id])
        }
      }
    }
    if (!Array.isArray(s.dirCruise) || s.dirCruise.length !== 2) s.dirCruise = [null, null]
    s.events = s.events.filter((event) => EVENT_DEFS.some((def) => def.id === event.defId))
    s.slowZones = s.slowZones.filter((zone) => !zone.reason.startsWith('台风'))
    // 将旧存档的选择题信号事件迁移为现场信号故障。
    for (const event of s.events) {
      if (!event.answered && event.defId !== 'signalFault' && !event.work) {
        const train = s.trains.find((value) => value.id === event.target.trainId)
        if (event.defId === 'breakdown' && train?.statusNote === '区间故障停车，等待调度处置') {
          train.hold = 'none'
          train.heldUntil = 0
        }
        initializeIncident(s, event)
        event.timeoutAt = s.time + 3 * 60 / TIME_SCALE
      }
      if (event.signalFailure) {
        event.signalFailure.durationSeconds ??= 180
        if (event.signalFailure.repairAt !== null) {
          event.signalFailure.repairAt = Math.min(event.signalFailure.repairAt, s.time + 6 * 60 / TIME_SCALE)
        }
      }
      if (event.defId !== 'signalFault' || event.answered || event.signalFailure) continue
      event.target = { stationIdx: event.target.stationIdx ?? event.target.sectionIdx ?? 0, dir: 0 }
      event.signalFailure = { repairAt: null, manualReleases: 0, overdue: false, repairNotified: false, durationSeconds: 180 }
      const def = EVENT_DEFS.find((value) => value.id === 'signalFault')!
      event.title = def.title
      event.desc = def.makeDesc(event.target, s)
    }
    syncSignalSystem(s)
    s.paused = true
    s.modal = null
    s.signalFocus = undefined
    s.controlFocus = undefined
    s.lastMsg = '已恢复本机保存的进度，点击 ▶ 继续值乘'
    return s
  } catch {
    return null
  }
}
