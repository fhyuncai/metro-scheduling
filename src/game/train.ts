import { BLOCK_LEN, DECEL, DEPOT_APPROACH, EMERGENCY_DECEL, TIME_SCALE, TRAIN_MOVE_SCALE } from './constants'
import { assignServicePlan, directionCruise, rebaseOriginServicePlan } from './servicePlan'
import {
  departureSignalStopAdvance,
  stationStopPosition,
} from './geometry'
import {
  blockIndexAt,
  departureSignalAspect,
  entrySignalApproachDistance,
  entrySignalAspectForTrain,
  movementSignalLimit,
  previewDepartureSignalAspect,
  redSignalsCrossed,
  requestDepartureSignal,
  signalRefKey,
  stationSignalLimit,
} from './signals'
import { BRAKE_DECEL, reachedStoppingPoint, speedTowardLimit, stationBrakeSpeed } from './trainMotion'
import type { Dir, GameState, LogEntry, SignalRef, TrainState } from './types'

export interface TrainOperations {
  arrive: (train: TrainState) => void
  leaveStation: (train: TrainState) => void
  passStation: (train: TrainState) => void
  advanceEmergencyPass: (train: TrainState) => void
  enterDepot: (train: TrainState) => void
  shouldPassStation: (train: TrainState) => boolean
  zoneLimitAt: (pos: number) => number | null
  triggerEmergencyStop: (train: TrainState, aheadTrainNum?: number, signalRisk?: boolean) => void
  signalOverrun: (train: TrainState, signal: SignalRef) => void
  addLog: (text: string, kind: LogEntry['kind']) => void
}

function targetDistance(s: GameState, train: TrainState): { target: number; distance: number } {
  if (train.depotMovement === 'inbound') {
    const target =
      train.returnDepot === 0
        ? -DEPOT_APPROACH
        : s.line!.loop
          ? s.geo!.km[s.line!.stations.length - 1] + DEPOT_APPROACH
          : s.geo!.total + DEPOT_APPROACH
    return { target, distance: Math.abs(target - train.pos) }
  }
  if (train.depotMovement === 'outbound') {
    const target = stationStopPosition(s, train.nextStopIdx, train.dir)
    return { target, distance: Math.abs(target - train.pos) }
  }
  const targetPos = stationStopPosition(s, train.nextStopIdx, train.dir)
  if (s.line!.loop) {
    const distance = train.dir === 0
      ? (targetPos - train.pos + s.geo!.total) % s.geo!.total
      : (train.pos - targetPos + s.geo!.total) % s.geo!.total
    return { target: targetPos, distance }
  }
  return {
    target: targetPos,
    distance: Math.max(0, train.dir === 0 ? targetPos - train.pos : train.pos - targetPos),
  }
}

function departureDirection(s: GameState, train: TrainState, stationIdx: number): Dir {
  if (s.line!.loop) return train.dir
  if (stationIdx === 0) return 0
  if (stationIdx === s.line!.stations.length - 1) return 1
  return train.dir
}

export function atCurrentStation(s: GameState, train: TrainState): boolean {
  let distance = Math.abs(train.pos - stationStopPosition(s, train.stopIdx, train.dir))
  if (s.line!.loop) distance = Math.min(distance, s.geo!.total - distance)
  if (distance <= 0.6) return true
  return false
}

function requestStationDeparture(
  s: GameState,
  train: TrainState,
  operations: TrainOperations,
  reason: 'departure' | 'dispatch',
) {
  if (train.servicePlan && !train.servicePlan.started && train.stopIdx === train.servicePlan.originIdx &&
    s.clock < train.servicePlan.departureAt) {
    rebaseOriginServicePlan(s, train, s.clock, Math.max(0, (s.time - train.lastArrival) * TIME_SCALE))
  }
  if (train.overrideEnabled && train.overrideSignals) {
    operations.leaveStation(train)
    return false
  }
  const dir = departureDirection(s, train, train.stopIdx)
  const aspect = requestDepartureSignal(s, train, train.stopIdx, dir, reason)
  if (aspect === 'red') {
    train.state = 'dwell'
    train.speed = 0
    train.dwellT = 0
    train.doorsOpenWhileWaiting = !!train.servicePlan && !train.servicePlan.started && train.stopIdx === train.servicePlan.originIdx
    train.statusNote = train.doorsOpenWhileWaiting ? '发车信号红灯，车门保持开启等待' : '发车信号红灯，已联系信号请求发车'
    return true
  }
  operations.leaveStation(train)
  return false
}

function preRequestStationDeparture(s: GameState, train: TrainState) {
  if (train.depotMovement === 'inbound' || (train.overrideEnabled && train.overrideSignals)) return
  const dir = departureDirection(s, train, train.stopIdx)
  const aspect = requestDepartureSignal(s, train, train.stopIdx, dir, 'departure')
  train.doorsOpenWhileWaiting = aspect === 'red' && !!train.servicePlan && !train.servicePlan.started && train.stopIdx === train.servicePlan.originIdx
  train.statusNote = train.doorsOpenWhileWaiting
    ? '发车信号红灯，车门保持开启等待'
    : aspect === 'green'
    ? '车门已关，等待发车时刻'
    : '车门已关，已联系信号请求发车'
}

function resumeHeldTrain(s: GameState, train: TrainState, operations: TrainOperations) {
  train.hold = 'none'
  train.heldUntil = 0
  if (train.servicePending && atCurrentStation(s, train)) {
    train.servicePending = false
    operations.arrive(train)
    return false
  }
  if (atCurrentStation(s, train)) {
    train.state = 'dwell'
    train.dwellT = 0
    train.statusNote =
      train.depotMovement === 'inbound' ? '扣停解除，驶入车库' : '扣停解除，联系信号请求发车'
  } else {
    train.state = 'run'
    train.departAt = s.clock
    train.statusNote = '扣停解除，恢复运行'
  }
  operations.addLog(`${train.num}号列车解除扣停`, 'ok')
}

export function stepTrain(
  s: GameState,
  train: TrainState,
  dt: number,
  operations: TrainOperations,
) {
  switch (train.state) {
    case 'turnback':
      return
    case 'held':
      if (!train.emergencyStop && s.time >= train.heldUntil) resumeHeldTrain(s, train, operations)
      return
    case 'dwell':
      if (train.hold !== 'none' || train.emergencyStop) {
        train.state = 'held'
        return
      }
      if (train.doorsOpenWhileWaiting && train.dwellT > 0 &&
        departureSignalAspect(s, train.stopIdx, departureDirection(s, train, train.stopIdx)) === 'green') {
        train.doorsOpenWhileWaiting = false
        train.statusNote = '车门已关，准备发车'
      }
      // 停站时长按游戏时钟计：20 秒停站在 3× 时钟下约 6.7 秒现实时间。
      const previousDwell = train.dwellT
      train.dwellT -= dt * TIME_SCALE
      const doorCloseAt = train.dwellTotal * 0.35
      if (previousDwell > doorCloseAt && train.dwellT <= doorCloseAt) {
        preRequestStationDeparture(s, train)
      }
      if (train.dwellT <= 1e-6) {
        if (train.depotMovement === 'inbound') operations.leaveStation(train)
        else requestStationDeparture(s, train, operations, 'departure')
      }
      return
    case 'run': {
      const { target, distance } = targetDistance(s, train)
      const depotMovement = train.depotMovement
      const pass = operations.shouldPassStation(train)
      const departureDir = departureDirection(s, train, train.nextStopIdx)
      const entryAspect = depotMovement
        ? 'green'
        : train.overrideEnabled && train.overrideSignals
          ? 'green'
        : entrySignalAspectForTrain(s, train.nextStopIdx, train.dir, train.id)
      let departureAspect: 'red' | 'green' = 'green'
      let departureStopDistance: number | null = null
      if (
        !depotMovement &&
        pass &&
        !(train.overrideEnabled && train.overrideSignals)
      ) {
        departureAspect = distance <= BLOCK_LEN
          ? requestDepartureSignal(s, train, train.nextStopIdx, departureDir, 'pass')
          : previewDepartureSignalAspect(s, train, train.nextStopIdx, departureDir)
      }

      // The train only combines limits supplied by its plan, signals, dispatch and actual condition.
      let vmax = train.overrideEnabled ? train.overrideSpeed : directionCruise(s, train.dir)
      let entryStopDistance: number | null = null

      if (!pass) {
        vmax = Math.min(vmax, stationBrakeSpeed(distance, dt))
      } else if (departureAspect === 'red') {
        departureStopDistance = Math.max(
          0,
          distance - departureSignalStopAdvance(s, train.nextStopIdx, train.dir),
        )
        vmax = Math.min(vmax, stationSignalLimit(departureStopDistance, dt, BRAKE_DECEL))
        train.statusNote = distance <= BLOCK_LEN ? '过站信号红灯，已联系信号请求通过' : '过站信号红灯，准备停车'
      }
      if (entryAspect === 'red') {
        const signalDistance = Math.max(
          0,
          distance - entrySignalApproachDistance(s, train.nextStopIdx, train.dir),
        )
        entryStopDistance = signalDistance
        vmax = Math.min(vmax, stationSignalLimit(signalDistance, dt, BRAKE_DECEL))
        train.statusNote = '入站信号红灯，停车等待'
      } else if (train.statusNote === '入站信号红灯，停车等待') {
        train.statusNote = train.toDepot ? '空车回库' : train.fault ? '故障限速运行' : '正常运行'
      }

      // 出站闭塞被占用时不应阻止列车驶入站台停车开门：只要列车将在本站停站，
      // 且已进入停站所在闭塞，站台由进站信号保护、发车由出站信号控制，
      // 前方的出站闭塞不影响进站停车（否则列车会被挡停在站台之前无法开门）。
      const stoppingBlock = pass
        ? -1
        : blockIndexAt(
            s,
            stationStopPosition(s, train.nextStopIdx, train.dir) +
              (train.dir === 0 ? -0.01 : 0.01),
          )
      const currentBlock = blockIndexAt(s, train.pos + (train.dir === 0 ? 0.01 : -0.01))
      const stopsInCurrentBlock = stoppingBlock === currentBlock
      const blockSignal =
        depotMovement
          ? {
              speedLimit: null,
              stopDistance: null,
              signalSpeedLimit: null,
              signalStopDistance: null,
              separationSpeedLimit: null,
              separationStopDistance: null,
              aheadTrainNum: null,
              aheadTrainSpeed: null,
            }
          : movementSignalLimit(
              s,
              train,
              dt,
              BRAKE_DECEL,
              (train.overrideEnabled && train.overrideSignals) || stopsInCurrentBlock,
            )
      if (blockSignal.signalSpeedLimit !== null) vmax = Math.min(vmax, blockSignal.signalSpeedLimit)
      else if (train.statusNote === '前方闭塞红灯停车' && !train.emergencyStop) {
        train.statusNote = train.overrideEnabled
          ? `超驰控制 ${Math.round(train.overrideSpeed * 3.6)}km/h`
          : train.toDepot
            ? '空车回库'
            : train.fault
              ? '故障限速运行'
              : '正常运行'
      }

      if (train.hold === 'now') vmax = 0
      if (!train.overrideEnabled && train.manualVmax !== null) vmax = Math.min(vmax, train.manualVmax)

      if (!train.overrideEnabled && train.fault) {
        if (!train.toDepot && train.fault.until !== undefined && s.time >= train.fault.until) {
          train.fault = null
          if (!train.emergencyStop) train.statusNote = '故障恢复，正常运行'
        } else {
          vmax = Math.min(vmax, train.fault.vmax)
        }
      }
      if (!train.overrideEnabled) {
        const zoneLimit = operations.zoneLimitAt(train.pos)
        if (zoneLimit !== null) vmax = Math.min(vmax, zoneLimit)
      }
      const nonAheadVmax = Math.max(0, vmax)

      if (blockSignal.speedLimit !== null) vmax = Math.min(vmax, blockSignal.speedLimit)
      const minRedStop = Math.min(
        departureStopDistance ?? Infinity,
        entryStopDistance ?? Infinity,
        blockSignal.signalStopDistance ?? Infinity,
      )
      // 突然转红时，常用制动已不足以停在信号前则立即施加紧急制动。
      const normalStoppingDistance = train.speed * train.speed * TRAIN_MOVE_SCALE / (2 * DECEL)
      const nextNormalSpeed = Math.max(0, train.speed - DECEL * dt)
      const nextNormalStep = nextNormalSpeed * dt * TRAIN_MOVE_SCALE
      if (!train.emergencyStop && train.speed > 1e-6 &&
        (normalStoppingDistance > minRedStop + train.speed * dt * TRAIN_MOVE_SCALE / 2 + 1 ||
          (nextNormalSpeed > 1e-6 && nextNormalStep > minRedStop))) {
        operations.triggerEmergencyStop(train, undefined, true)
      }
      if (!train.emergencyStop && blockSignal.separationSpeedLimit !== null && blockSignal.separationStopDistance !== null) {
        const aheadStop = blockSignal.separationStopDistance
        const aheadLimit = blockSignal.separationSpeedLimit
        const aheadSpeed = blockSignal.aheadTrainSpeed ?? 0
        const relativeSpeed = Math.max(0, train.speed - aheadSpeed)
        const normalStoppingDistance = relativeSpeed * relativeSpeed * TRAIN_MOVE_SCALE / (2 * DECEL)
        const nextClosingStep = Math.max(0, train.speed - DECEL * dt - aheadSpeed) * dt * TRAIN_MOVE_SCALE
        if (
          minRedStop > aheadStop &&
          aheadLimit < nonAheadVmax &&
          relativeSpeed > 0.2 &&
          (normalStoppingDistance > aheadStop + relativeSpeed * dt * TRAIN_MOVE_SCALE / 2 + 1 || nextClosingStep > aheadStop)
        ) {
          operations.triggerEmergencyStop(train, blockSignal.aheadTrainNum ?? undefined)
        }
      }
      if (train.emergencyStop) vmax = 0
      vmax = Math.max(0, vmax)

      train.speed = speedTowardLimit(
        train.speed,
        vmax,
        dt,
        train.emergencyStop ? EMERGENCY_DECEL : DECEL,
      )

      if (train.emergencyStop && train.speed <= 1e-6) {
        train.speed = 0
        train.state = 'held'
        train.statusNote = train.statusNote.includes('目视风险')
          ? train.statusNote.replace('紧急制动中', '已停稳，待解除')
          : '紧急停车，待解除'
        return
      }
      if (!train.emergencyStop && train.hold === 'now' && train.speed <= 0.2) {
        train.speed = 0
        train.state = 'held'
        train.statusNote = '应急扣停'
        return
      }

      const step = train.speed * dt * TRAIN_MOVE_SCALE
      const advancePosition = (delta: number) => {
        const crossed = train.emergencyStop ? redSignalsCrossed(s, train, delta) : []
        if (s.line!.loop) {
          if (depotMovement) {
            train.pos += (target >= train.pos ? 1 : -1) * delta
          } else {
            train.pos += (train.dir === 0 ? 1 : -1) * delta
            if (train.pos >= s.geo!.total) train.pos -= s.geo!.total
            if (train.pos < 0) train.pos += s.geo!.total
          }
        } else {
          train.pos += (train.dir === 0 ? 1 : -1) * delta
        }
        for (const signal of crossed) {
          const key = signalRefKey(signal)
          if (train.emergencyPassedSignals?.includes(key)) continue
          const passed = train.emergencyPassedSignals ?? (train.emergencyPassedSignals = [])
          passed.push(key)
          operations.signalOverrun(train, signal)
        }
      }
      const finishStopHold = (fallbackNote: string) => {
        train.speed = 0
        if (train.emergencyStop) {
          train.state = 'held'
          train.statusNote = train.statusNote.includes('目视风险')
            ? train.statusNote.replace('紧急制动中', '已停稳，待解除')
            : '紧急停车，待解除'
        } else {
          train.statusNote = fallbackNote
        }
      }
      if (!train.emergencyStop && departureStopDistance !== null && step >= departureStopDistance) {
        advancePosition(Math.max(0, departureStopDistance))
        finishStopHold('过站信号红灯，停车等待')
        return
      }
      // 常用制动仍保留停车余量；紧急制动则继续按实际速度移动。
      if (!train.emergencyStop && entryStopDistance !== null && step >= entryStopDistance) {
        advancePosition(Math.max(0, entryStopDistance))
        finishStopHold('入站信号红灯，停车等待')
        return
      }
      // 紧急制动可越过信号，但仍保留前车车距的硬边界。
      const blockStopDistance = train.emergencyStop ? blockSignal.separationStopDistance : blockSignal.stopDistance
      if (
        blockStopDistance !== null &&
        blockStopDistance < distance - 0.01 &&
        step >= blockStopDistance
      ) {
        advancePosition(blockStopDistance)
        finishStopHold('前方闭塞红灯停车')
        return
      }
      if (train.emergencyStop) {
        if (depotMovement === 'inbound' && reachedStoppingPoint(distance, step, train.speed)) {
          train.pos = target
          operations.enterDepot(train)
          return
        }
        const atTerminus = !depotMovement && !s.line!.loop &&
          (train.nextStopIdx === 0 || train.nextStopIdx === s.line!.stations.length - 1)
        if (depotMovement === 'outbound' && step >= distance) {
          train.pos = target
          operations.arrive(train)
          finishStopHold('紧急停车，待解除')
          return
        }
        advancePosition(step)
        if (!depotMovement && !atTerminus && step >= distance) operations.advanceEmergencyPass(train)
        return
      }
      if (reachedStoppingPoint(distance, step, train.speed)) {
        if (depotMovement === 'inbound') {
          train.pos = target
          operations.enterDepot(train)
          return
        }
        if (
          pass &&
          !(train.overrideEnabled && train.overrideSignals) &&
          departureSignalAspect(s, train.nextStopIdx, departureDir) !== 'green'
        ) {
          train.speed = 0
          return
        }
        if (
          !depotMovement &&
          !(train.overrideEnabled && train.overrideSignals) &&
          entrySignalAspectForTrain(s, train.nextStopIdx, train.dir, train.id) === 'red'
        ) {
          train.speed = 0
          return
        }
        train.pos = s.line!.loop ? target % s.geo!.total : target
        if (pass && train.hold === 'none') {
          train.stopIdx = train.nextStopIdx
          operations.passStation(train)
        } else {
          train.speed = 0
          operations.arrive(train)
        }
        return
      }
      advancePosition(step)
      return
    }
    case 'out':
      return
  }
}

// 停站列车立即关门并请求发车。未开始的运行图若还没到点，改从当前时刻重排，避免后站整趟被记成早点。
export function departNow(
  s: GameState,
  train: TrainState,
  operations: TrainOperations,
): boolean {
  if (train.state !== 'dwell' || train.toDepot || train.hold !== 'none' || train.emergencyStop || train.turnbackPhase) return false
  const plan = train.servicePlan
  if (plan && !plan.started && s.clock < plan.departureAt) {
    const trip = plan.trip
    const kind = plan.kind
    assignServicePlan(s, train, train.stopIdx, s.clock, kind, 0)
    if (train.servicePlan) train.servicePlan.trip = trip
  }
  train.dwellT = 0
  train.doorsOpenWhileWaiting = false
  train.statusNote = '调度要求立即关门发车'
  return requestStationDeparture(s, train, operations, 'departure')
}

export function dispatchReleaseAtStation(
  s: GameState,
  train: TrainState,
  operations: TrainOperations,
) {
  train.hold = 'none'
  train.heldUntil = 0
  if (train.emergencyStop) {
    if (train.speed <= 1e-6) {
      train.speed = 0
      train.state = 'held'
      if (!train.statusNote.includes('目视风险')) train.statusNote = '紧急停车，待解除'
    }
    return false
  }
  // 现场防护解除时只解除扣车，折返列车仍由存放线与进路状态机接续。
  if (train.state === 'turnback') {
    train.statusNote = '折返防护解除，按原进路继续接续'
    return false
  }
  if (train.servicePending && atCurrentStation(s, train)) {
    train.servicePending = false
    operations.arrive(train)
    return false
  }
  if (!atCurrentStation(s, train)) {
    train.state = 'run'
    train.departAt = s.clock
    train.statusNote = '扣停解除，恢复运行'
    return false
  }
  if (train.depotMovement === 'inbound') {
    train.state = 'dwell'
    train.dwellT = 0
    operations.leaveStation(train)
    return false
  }
  train.state = 'dwell'
  if (train.dwellT > 0) return false
  train.dwellT = 0
  return requestStationDeparture(s, train, operations, 'dispatch')
}
