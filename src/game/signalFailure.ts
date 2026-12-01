import type { Dir, GameEvent, GameState } from './types'

export function signalFailureAt(s: GameState, stationIdx: number, dir: Dir): GameEvent | undefined {
  return s.events.find((event) =>
    !event.answered && event.signalFailure &&
    event.target.stationIdx === stationIdx && event.target.dir === dir,
  )
}

export function signalRepairComplete(s: GameState, event: GameEvent): boolean {
  const repairAt = event.signalFailure?.repairAt
  return repairAt !== null && repairAt !== undefined && s.time >= repairAt
}

export function signalFailureStatus(s: GameState, event: GameEvent): string {
  if (!event.signalFailure) return ''
  if (signalRepairComplete(s, event)) return '抢修完成 · 请恢复自动'
  if (event.signalFailure.repairAt !== null) return '抢修中 · 请逐列放行'
  return event.signalFailure.overdue ? '已超时 · 故障仍在持续' : '自动控制故障 · 待联系抢修'
}
