import { ACCEL, DECEL, TRAIN_MOVE_SCALE } from './constants'

// 位移按 TRAIN_MOVE_SCALE 加速，制动曲线按同一倍率换算。
export const BRAKE_DECEL = DECEL / TRAIN_MOVE_SCALE

// 求出的速度走完本步后仍落在制动曲线上，避免在大步长下冲过停车点。
export function stationBrakeSpeed(distance: number, dt: number): number {
  if (distance <= 0) return 0
  const lag = DECEL * dt
  return Math.max(0, -lag + Math.sqrt(lag * lag + 2 * BRAKE_DECEL * distance))
}

export function speedTowardLimit(speed: number, limit: number, dt: number, decel = DECEL): number {
  const next = speed < limit
    ? Math.min(limit, speed + ACCEL * dt)
    : Math.max(limit, speed - decel * dt)
  return Math.max(0, next)
}

// 0.6m 是到站容差，车速也须降到接近停车才算到标。
export function reachedStoppingPoint(remaining: number, step: number, speed: number): boolean {
  return step >= remaining || (remaining <= 0.6 && speed <= 0.4)
}
