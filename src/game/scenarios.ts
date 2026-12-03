import type { HeadwayStrategy, ScenarioDef } from './types'
import { CONTINUOUS_HEADWAY, OFFPEAK_HEADWAY, PEAK_HEADWAY, SHIFT_START } from './constants'

export const SCENARIOS: ScenarioDef[] = [
  {
    id: 'weekday',
    name: '普通工作日',
    icon: '💼',
    desc: '全天常规客流，早晚上下班高峰',
    startHour: 5.3,
  },
  {
    id: 'peak',
    name: '工作日早高峰',
    icon: '🚇',
    desc: '从清晨起直面早高峰，考验疏运能力',
    startHour: 6,
  },
  {
    id: 'evening',
    name: '工作日晚高峰',
    icon: '🌆',
    desc: '傍晚返程大客流与突发状况交织',
    startHour: 16.5,
  },
  {
    id: 'weekend',
    name: '周末',
    icon: '🎡',
    desc: '全天平稳但午后客流回升',
    startHour: 6.5,
  },
  {
    id: 'holiday',
    name: '节假日高峰',
    icon: '🎉',
    desc: '全天高客流，枢纽站压力极大',
    startHour: 6.5,
  },
]

export function scenarioStartTime(scenarioId: string): number {
  const scenario = SCENARIOS.find((candidate) => candidate.id === scenarioId)
  return Math.max(SHIFT_START, Math.round((scenario?.startHour ?? SHIFT_START / 3600) * 3600))
}

function piecewise(t: number, points: [number, number][]): number {
  if (t <= points[0][0]) return points[0][1]
  for (let i = 1; i < points.length; i++) {
    const [t1, v1] = points[i - 1]
    const [t2, v2] = points[i]
    if (t <= t2) {
      const f = (t - t1) / (t2 - t1)
      return v1 + (v2 - v1) * f
    }
  }
  return points[points.length - 1][1]
}

export function headwayMin(scenario: string, t: number): number {
  const h = t / 3600
  switch (scenario) {
    case 'holiday':
      return piecewise(h, [
        [5, 7],
        [6.5, 4],
        [7.5, 3.5],
        [19, 4],
        [21, 5.5],
        [23, 7],
      ])
    case 'weekend':
      return piecewise(h, [
        [5, 8],
        [8, 7],
        [10, 5.5],
        [14, 5],
        [20, 6.5],
        [23, 8],
      ])
    case 'peak':
    case 'weekday':
    case 'evening':
      // 早班从 05:20 起直接按 3 分钟间隔组织；09:00 立即恢复 7 分钟。
      if (h >= 5 + 20 / 60 && h < 9) return 3
      return piecewise(h, [
        [5, 7],
        [9, 7],
        [18, 7],
        [18.5, 3.8],
        [21, 3.8],
        [21.5, 6],
        [22.5, 7],
      ])
    default:
      return 6
  }
}

// 发车间隔策略覆盖：默认沿用场景时刻表，其余为固定间隔。
export function strategyHeadwayMin(strategy: HeadwayStrategy, baseMin: number): number {
  switch (strategy) {
    case 'offpeak':
      return OFFPEAK_HEADWAY
    case 'peak':
      return PEAK_HEADWAY
    case 'continuous':
      return CONTINUOUS_HEADWAY
    default:
      return baseMin
  }
}

// 当前生效的目标发车间隔（游戏分钟）。
export function effectiveHeadwayMin(s: {
  cfg: { scenarioId: string } | null
  clock: number
  headwayStrategy: HeadwayStrategy
  depots?: { dispatchStrategy?: HeadwayStrategy; scheduledHeadwayMin?: number }[]
}): number {
  const timetable = headwayMin(s.cfg!.scenarioId, s.clock)
  // 排定的维持间隔只盖过清晨的短间隔，09:00 后回到时刻表，晚高峰不再被开班计划压住。
  if (s.headwayStrategy === 'default' && s.depots?.length && s.clock < 9 * 3600) {
    const planned = s.depots
      .filter((depot) => (depot.dispatchStrategy ?? 'default') === 'default' && depot.scheduledHeadwayMin != null)
      .map((depot) => depot.scheduledHeadwayMin!)
    if (planned.length === s.depots.length && planned.every((value) => timetable < value)) {
      return Math.min(...planned)
    }
  }
  return strategyHeadwayMin(s.headwayStrategy, timetable)
}

export function effectiveDepotHeadwayMin(
  s: {
    cfg: { scenarioId: string } | null
    clock: number
    headwayStrategy: HeadwayStrategy
    depots: { dispatchStrategy?: HeadwayStrategy; scheduledHeadwayMin?: number }[]
  },
  depotId: number,
): number {
  const strategy = s.depots[depotId].dispatchStrategy ?? s.headwayStrategy
  const timetable = headwayMin(s.cfg!.scenarioId, s.clock)
  const planned = s.depots[depotId].scheduledHeadwayMin
  if (strategy === 'default' && planned != null && timetable < planned && s.clock < 9 * 3600) return planned
  return strategyHeadwayMin(strategy, timetable)
}

export function offPeakDemandScale(transferCount: number, isOffPeak: boolean): number {
  if (!isOffPeak) return 1
  if (transferCount >= 3) return 0.84
  if (transferCount > 0) return 0.9
  return 0.95
}

export function demandFactor(scenario: string, t: number): number {
  const h = t / 3600
  switch (scenario) {
    case 'holiday':
      return piecewise(h, [
        [5, 0.3],
        [7, 0.7],
        [9, 1],
        [20, 1],
        [21.5, 0.65],
        [23, 0.35],
      ])
    case 'weekend':
      return piecewise(h, [
        [5, 0.2],
        [8, 0.45],
        [11, 0.7],
        [15, 0.8],
        [20, 0.6],
        [23, 0.3],
      ])
    case 'peak':
      return piecewise(h, [
        [5.33, 0.05],
        [6, 0.1],
        [6.5, 0.35],
        [6.9, 0.7],
        [7, 1.1],
        [9, 1.1],
        [9.5, 0.45],
        [12, 0.3],
        [17.5, 0.4],
        [18.5, 0.72],
        [21, 0.72],
        [21.5, 0.35],
        [22.5, 0.15],
      ])
    case 'evening':
      return piecewise(h, [
        [5.33, 0.04],
        [6.0, 0.08],
        [6.5, 0.3],
        [7, 0.85],
        [9, 0.85],
        [9.5, 0.4],
        [16.5, 0.35],
        [18, 0.5],
        [18.5, 0.82],
        [21, 0.82],
        [21.5, 0.4],
        [22.5, 0.15],
      ])
    case 'weekday':
    default:
      return piecewise(h, [
        [5.33, 0.04],
        [6.0, 0.08],
        [6.5, 0.3],
        [7, 1],
        [9, 1],
        [9.5, 0.45],
        [10.5, 0.35],
        [13, 0.35],
        [17.5, 0.45],
        [18.5, 0.78],
        [21, 0.78],
        [21.5, 0.4],
        [22.5, 0.15],
      ])
  }
}

export function dirSplit(scenario: string, t: number): number {
  const h = t / 3600
  switch (scenario) {
    case 'evening':
      return piecewise(h, [
        [5.33, 0.5],
        [7, 0.68],
        [9, 0.68],
        [10, 0.5],
        [18, 0.45],
        [18.5, 0.36],
        [21, 0.36],
        [22.5, 0.5],
      ])
    case 'weekend':
    case 'holiday':
      return 0.5
    case 'weekday':
    case 'peak':
    default:
      return piecewise(h, [
        [5.33, 0.5],
        [6.3, 0.52],
        [7, 0.7],
        [9, 0.7],
        [9.5, 0.55],
        [12, 0.5],
        [18, 0.48],
        [18.5, 0.38],
        [21, 0.38],
        [22.5, 0.5],
      ])
  }
}
