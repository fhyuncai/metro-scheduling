import type { Dir, GameState } from './types'
import {
  BLOCK_LEN,
  TRACK_SECTION_PX,
  TRACK_SIGNAL_PX,
  TRACK_STATION_PX,
  TRACK_TRAIN_OFFSET_PX,
  TRACK_TRAIN_PX,
} from './constants'

function approachSectionIndex(s: GameState, stationIdx: number, dir: Dir): number {
  const n = s.line!.stations.length
  if (dir === 0) {
    return stationIdx > 0 ? stationIdx - 1 : s.line!.loop ? n - 1 : 0
  }
  return stationIdx < n - 1 ? stationIdx : s.line!.loop ? n - 1 : n - 2
}

export function trackSectionPixelSpan(s: GameState, sectionIdx: number): number {
  return s.geo!.sectionBlocks[sectionIdx] * TRACK_SECTION_PX
}

export function trackMetersPerPixel(s: GameState, stationIdx = 0, dir: Dir = 0): number {
  const sectionIdx = approachSectionIndex(s, stationIdx, dir)
  const count = s.geo!.sectionBlocks[sectionIdx]
  const approachBlockPixels = TRACK_SECTION_PX + (count === 1 ? TRACK_STATION_PX : TRACK_STATION_PX / 2)
  return BLOCK_LEN / approachBlockPixels
}

export function signalLampDistance(s: GameState, stationIdx = 0, dir: Dir = 0): number {
  return TRACK_SIGNAL_PX * trackMetersPerPixel(s, stationIdx, dir)
}

// 区间信号灯画在闭塞边界的来车一侧，灯身占一个灯径。车头停在灯的近端，
// 与入站红灯相同；中心因此退开一个灯径、半个车长和车头偏移。
// 首、末闭塞在画面上还包含半个站台间距，中间闭塞只有标准区间高度，按来车侧像素换算。
export function blockSignalStopOffset(
  s: GameState,
  sectionIdx: number,
  boundaryIdx: number,
  dir: Dir,
): number {
  const count = s.geo!.sectionBlocks[sectionIdx]
  const approachBlockIdx = dir === 0 ? boundaryIdx : boundaryIdx + 1
  const approachPixels = TRACK_SECTION_PX +
    (approachBlockIdx === 0 || approachBlockIdx === count - 1 ? TRACK_STATION_PX / 2 : 0)
  const stopPixels = TRACK_SIGNAL_PX + TRACK_TRAIN_PX / 2 + TRACK_TRAIN_OFFSET_PX
  return stopPixels * BLOCK_LEN / approachPixels
}

// 列车车头越过区间信号机的中心位置；正常停车点比它再退一个灯径。
export function blockSignalCrossOffset(s: GameState, sectionIdx: number, boundaryIdx: number, dir: Dir): number {
  const stopPixels = TRACK_SIGNAL_PX + TRACK_TRAIN_PX / 2 + TRACK_TRAIN_OFFSET_PX
  return blockSignalStopOffset(s, sectionIdx, boundaryIdx, dir) *
    (TRACK_TRAIN_PX / 2 + TRACK_TRAIN_OFFSET_PX) / stopPixels
}

// 列车中心到入站信号越过点的距离：此时车头恰好经过信号灯。
export function entrySignalCrossDistance(s: GameState, stationIdx = 0, dir: Dir = 0): number {
  return (
    (TRACK_STATION_PX / 2 + TRACK_TRAIN_PX / 2 + TRACK_TRAIN_OFFSET_PX) *
    trackMetersPerPixel(s, stationIdx, dir)
  )
}

// 红灯停车时，再向信号前方保留一个灯直径。
export function entrySignalStopDistance(s: GameState, stationIdx = 0, dir: Dir = 0): number {
  return entrySignalCrossDistance(s, stationIdx, dir) + signalLampDistance(s, stationIdx, dir)
}

// 过站列车在出站信号前停车，相对站点中心需要提前的距离。
export function departureSignalStopAdvance(s: GameState, stationIdx = 0, dir: Dir = 0): number {
  const pixels =
    TRACK_TRAIN_PX / 2 +
    TRACK_TRAIN_OFFSET_PX +
    TRACK_SIGNAL_PX * 2 -
    TRACK_STATION_PX / 2
  return Math.max(0, pixels * trackMetersPerPixel(s, stationIdx, dir))
}

// 正常停站沿来车方向提前一个信号灯直径；减速、到达和 UI 均使用这一物理坐标。
export function stationStopPosition(s: GameState, stationIdx: number, dir: Dir): number {
  const lampDistance = signalLampDistance(s, stationIdx, dir)
  return s.geo!.km[stationIdx] + (dir === 0 ? -lampDistance : lampDistance)
}
