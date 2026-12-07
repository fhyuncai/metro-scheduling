import { TIME_SCALE } from './constants'
import { blockIndexAt, signalRestrictionReason } from './signals'
import { depotHasPendingOriginTrain } from './servicePlan'
import { canOperateTurnbackRoute, turnbackFacility, turnbackTrain, turnbackWaitingReason } from './turnbacks'
import type { DepotId, DispatchTask, GameState, TrainState } from './types'

export function trainWaitingReason(s: GameState, train: TrainState): string {
  if (train.turnbackPhase === 'terminal') {
    return train.hold !== 'none' ? '调度扣车未解除' : train.statusNote
  }
  if (train.state === 'turnback') {
    const facility = turnbackFacility(s, train.stopIdx)
    return facility ? turnbackWaitingReason(s, facility, train) : train.statusNote
  }
  if (train.emergencyStop) {
    if (train.speed > 0) return '紧急制动停车中，需完全停稳后方可解除'
    return train.statusNote || '已紧急停车，等待人工解除'
  }
  if (train.hold !== 'none') return train.hold === 'next' ? '调度已下令下一站扣车' : '调度扣车，等待手动放行'
  if (train.statusNote.includes('运行图')) return '乘降完成，等待本班计划发车时刻'
  if (train.statusNote.includes('入站信号红灯')) return signalRestrictionReason(s, 'entry', train.nextStopIdx, train.dir)
  if (train.statusNote.includes('发车信号红灯') || train.statusNote.includes('过站信号红灯')) {
    return signalRestrictionReason(s, 'departure', train.state === 'dwell' ? train.stopIdx : train.nextStopIdx, train.dir)
  }
  if (train.statusNote === '前方闭塞红灯停车') {
    const block = blockIndexAt(s, train.pos + (train.dir === 0 ? 0.01 : -0.01))
    const next = (block + (train.dir === 0 ? 1 : -1) + s.geo!.blockCount) % s.geo!.blockCount
    const signal = s.signals.blockSignals.find((value) => value.dir === train.dir && value.protectedBlockIdx === next)
    if (signal?.aspect === 'red') return signalRestrictionReason(s, 'block', signal.sectionIdx, train.dir, signal.boundaryIdx)
    if (signal?.controlMode === 'once' && signal.onceFor && signal.onceFor !== train.id) {
      const authorized = s.trains.find((other) => other.id === signal.onceFor)
      return `本次信号授权属于 #${authorized?.num ?? '—'}，等待下一次放行`
    }
    const ahead = s.trains.flatMap((other) => {
      if (other.id === train.id || other.dir !== train.dir || other.state === 'out' || other.depotMovement !== null ||
        (other.state === 'turnback' && ['stored', 'awaiting_out', 'exiting'].includes(other.turnbackPhase ?? ''))) return []
      let distance = train.dir === 0 ? other.pos - train.pos : train.pos - other.pos
      if (s.line!.loop) distance = (distance + s.geo!.total) % s.geo!.total
      return distance > 0 ? [{ other, distance }] : []
    }).sort((a, b) => a.distance - b.distance)[0]?.other
    return ahead ? `等待前车 #${ahead.num} 拉开安全距离` : '等待前车拉开安全距离'
  }
  return train.statusNote
}

export function depotWaitingReason(s: GameState, depotId: DepotId): string {
  const depot = s.depots[depotId]
  if (s.clock > s.endAt && s.lastDepartureSent[depotId]) return '运营计划结束'
  if (s.dispatchQueue[depotId] > 0) {
    return depot.ready.some((vehicle) => (vehicle.readyAt ?? 0) <= s.time)
      ? '手动加开已排队，等待出库进路开放' : '手动加开已排队，等待车辆就绪'
  }
  if (depot.plannedFullRemaining !== undefined && depot.plannedShortRemaining !== undefined &&
    depot.plannedFullRemaining + depot.plannedShortRemaining === 0) return '计划车辆已配足'
  if (s.clock < s.endAt && depotHasPendingOriginTrain(s, depotId)) return '始发站已有待发列车'
  if (!depot.ready.some((vehicle) => (vehicle.readyAt ?? 0) <= s.time)) return '等待整备或检修车辆就绪'
  return depot.nextDispatchAt <= s.time ? '计划补车到时，等待发车条件' : '按计划等待下一次补车'
}

export function dispatchTasks(s: GameState) {
  const tasks: DispatchTask[] = []
  for (const facility of s.turnbacks) {
    const train = turnbackTrain(s, facility)
    if (!train) continue
    const ready = canOperateTurnbackRoute(s, facility.stationIdx)
    const remain = Math.max(0, (train.turnbackReadyAt - s.time) * TIME_SCALE)
    tasks.push({
      key: `turnback:${facility.stationIdx}`, kind: 'station', id: String(facility.stationIdx),
      title: `${s.line!.stations[facility.stationIdx].name} · #${train.num}折返`,
      detail: `${turnbackWaitingReason(s, facility)}${remain > 0 ? ` · ${Math.ceil(remain)}秒` : ''}`,
      status: ready && facility.controlMode === 'manual' ? '可办理' : facility.route || train.turnbackPhase === 'stored' ? '执行中' : '等待中',
      priority: ready && facility.controlMode === 'manual' ? 0 : 2,
    })
  }
  for (const train of s.trains) {
    if ((train.state === 'turnback' && train.turnbackPhase !== 'terminal') || train.state === 'out') continue
    if (train.emergencyStop || train.hold !== 'none' || (train.speed < 0.2 && train.statusNote.includes('红灯'))) {
      tasks.push({ key: train.id, kind: 'train', id: train.id, title: `#${train.num} · ${s.line!.stations[train.stopIdx].name}附近`,
        detail: trainWaitingReason(s, train), status: (train.emergencyStop && train.speed > 0) ? '执行中' : (train.emergencyStop || train.hold !== 'none') ? '可办理' : '等待中', priority: train.emergencyStop ? 0 : 1 })
    }
  }
  for (const depot of s.depots) {
    if (s.dispatchQueue[depot.id] === 0) continue
    tasks.push({ key: `depot:${depot.id}`, kind: 'depot', id: String(depot.id), title: `${s.line!.stations[depot.stationIdx].name}车库 · 加开${s.dispatchQueue[depot.id]}列`,
      detail: depotWaitingReason(s, depot.id), status: '等待中', priority: 1 })
  }
  return tasks.sort((a, b) => a.priority - b.priority)
}
