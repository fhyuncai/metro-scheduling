import { ACCEL, BLOCK_LEN, DECEL, DEPOT_APPROACH, TIME_SCALE, TRAIN_MOVE_SCALE } from './constants'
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
  requestDepartureSignal,
  stationSignalLimit,
} from './signals'
import type { Dir, GameState, LogEntry, TrainState } from './types'

// 列车位移按 TRAIN_MOVE_SCALE 倍加速后，制动曲线需按同一倍率换算，
// 才能保证同样的距离内平滑停车（巡航限速不变）。
const BRAKE_DECEL = DECEL / TRAIN_MOVE_SCALE

// 停车点要算上这一步会驶过的距离：求出的速度走完本步后仍落在制动曲线上。
// 只按当前剩余距离开方时，大步长下会带着十几公里撞上到站点再被截成 0。
function stationBrakeSpeed(distance: number, dt: number): number {
  if (distance <= 0) return 0
  const lag = DECEL * dt
  return Math.max(0, -lag + Math.sqrt(lag * lag + 2 * BRAKE_DECEL * distance))
}

export interface TrainOperations {
  arrive: (train: TrainState) => void
  leaveStation: (train: TrainState) => void
  passStation: (train: TrainState) => void
  enterDepot: (train: TrainState) => void
  shouldPassStation: (train: TrainState) => boolean
  zoneLimitAt: (pos: number) => number | null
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

function atCurrentStation(s: GameState, train: TrainState): boolean {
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
  if (train.servicePlan && !train.servicePlan.started && s.clock < train.servicePlan.departureAt) {
    train.state = 'dwell'
    train.speed = 0
    train.dwellT = 0
    train.statusNote = '车门已关，等待运行图发车时刻'
    return true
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
    train.statusNote = '发车信号红灯，已联系信号请求发车'
    return true
  }
  operations.leaveStation(train)
  return false
}

function preRequestStationDeparture(s: GameState, train: TrainState) {
  if (train.depotMovement === 'inbound' || (train.overrideEnabled && train.overrideSignals)) return
  const dir = departureDirection(s, train, train.stopIdx)
  const aspect = requestDepartureSignal(s, train, train.stopIdx, dir, 'departure')
  train.statusNote = aspect === 'green'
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
      if (s.time >= train.heldUntil) resumeHeldTrain(s, train, operations)
      return
    case 'dwell':
      if (train.hold !== 'none') {
        train.state = 'held'
        return
      }
      // 停站时长按游戏时钟计：30 秒停站在 3× 时钟下应在 10 秒现实时间内完成。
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
        distance <= BLOCK_LEN &&
        !(train.overrideEnabled && train.overrideSignals)
      ) {
        departureAspect = requestDepartureSignal(
          s,
          train,
          train.nextStopIdx,
          departureDir,
          'pass',
        )
      }

      // The train only combines limits supplied by its plan, signals, dispatch and actual condition.
      let vmax = train.overrideEnabled ? train.overrideSpeed : s.line!.cruise
      let entryStopDistance: number | null = null

      if (!pass) {
        vmax = Math.min(vmax, stationBrakeSpeed(distance, dt))
      } else if (departureAspect === 'red') {
        departureStopDistance = Math.max(
          0,
          distance - departureSignalStopAdvance(s, train.nextStopIdx, train.dir),
        )
        vmax = Math.min(vmax, stationSignalLimit(departureStopDistance, dt, BRAKE_DECEL))
        train.statusNote = '过站信号红灯，已联系信号请求通过'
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
          ? { speedLimit: null, stopDistance: null }
          : movementSignalLimit(
              s,
              train,
              dt,
              BRAKE_DECEL,
              (train.overrideEnabled && train.overrideSignals) || stopsInCurrentBlock,
            )
      if (blockSignal.speedLimit !== null) vmax = Math.min(vmax, blockSignal.speedLimit)
      else if (train.statusNote === '前方闭塞红灯停车') {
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
          train.statusNote = '故障恢复，正常运行'
        } else {
          vmax = Math.min(vmax, train.fault.vmax)
        }
      }
      if (!train.overrideEnabled) {
        const zoneLimit = operations.zoneLimitAt(train.pos)
        if (zoneLimit !== null) vmax = Math.min(vmax, zoneLimit)
      }
      vmax = Math.max(0, vmax)

      if (train.speed < vmax) train.speed = Math.min(vmax, train.speed + ACCEL * dt)
      else if (train.speed > vmax) train.speed = Math.max(vmax, train.speed - DECEL * dt)
      train.speed = Math.max(0, train.speed)

      if (train.hold === 'now' && train.speed <= 0.2) {
        train.speed = 0
        train.state = 'held'
        train.statusNote = '应急扣停'
        return
      }

      const step = train.speed * dt * TRAIN_MOVE_SCALE
      if (departureStopDistance !== null && step >= departureStopDistance) {
        const safeStep = Math.max(0, departureStopDistance)
        if (s.line!.loop) {
          train.pos += (train.dir === 0 ? 1 : -1) * safeStep
          if (train.pos >= s.geo!.total) train.pos -= s.geo!.total
          if (train.pos < 0) train.pos += s.geo!.total
        } else {
          train.pos += (train.dir === 0 ? 1 : -1) * safeStep
        }
        train.speed = 0
        train.statusNote = '过站信号红灯，停车等待'
        return
      }
      // 制动曲线负责平滑减速，硬边界保证高倍率位移下车头也绝不会跨过红灯。
      if (entryStopDistance !== null && step >= entryStopDistance) {
        const safeStep = Math.max(0, entryStopDistance)
        if (s.line!.loop) {
          train.pos += (train.dir === 0 ? 1 : -1) * safeStep
          if (train.pos >= s.geo!.total) train.pos -= s.geo!.total
          if (train.pos < 0) train.pos += s.geo!.total
        } else {
          train.pos += (train.dir === 0 ? 1 : -1) * safeStep
        }
        train.speed = 0
        train.statusNote = '入站信号红灯，停车等待'
        return
      }
      // The braking curve is the normal control path. The hard boundary clamp is
      // the final interlocking guarantee when a block turns red during braking.
      if (
        blockSignal.stopDistance !== null &&
        blockSignal.stopDistance < distance - 0.01 &&
        step >= blockSignal.stopDistance
      ) {
        const safeStep = blockSignal.stopDistance
        if (s.line!.loop) {
          train.pos += (train.dir === 0 ? 1 : -1) * safeStep
          if (train.pos >= s.geo!.total) train.pos -= s.geo!.total
          if (train.pos < 0) train.pos += s.geo!.total
        } else {
          train.pos += (train.dir === 0 ? 1 : -1) * safeStep
        }
        train.speed = 0
        train.statusNote = '前方闭塞红灯停车'
        return
      }
      // 0.6m 是到站容差，不能在曲线速度还没降下来时提前截成 0。
      if (step >= distance || (distance <= 0.6 && train.speed <= 0.4)) {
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
      if (s.line!.loop) {
        if (depotMovement) {
          train.pos += (target >= train.pos ? 1 : -1) * step
        } else {
          train.pos += (train.dir === 0 ? 1 : -1) * step
          if (train.pos >= s.geo!.total) train.pos -= s.geo!.total
          if (train.pos < 0) train.pos += s.geo!.total
        }
      } else {
        train.pos += (train.dir === 0 ? 1 : -1) * step
      }
      return
    }
    case 'out':
      return
  }
}

export function dispatchReleaseAtStation(
  s: GameState,
  train: TrainState,
  operations: TrainOperations,
) {
  train.hold = 'none'
  train.heldUntil = 0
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
