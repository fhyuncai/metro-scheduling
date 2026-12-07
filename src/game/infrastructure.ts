import type { LineDef } from './data'

// 依据公开站点经纬度估算相邻站直线距离，再离散为 1–4 个 800 米闭塞。
// 市域机场线站距按公开里程用同样的 800 米一份取整，超过 4 个闭塞时不截断。
// 它用于模拟区间容量和运行时间，并不表示真实线路的信号闭塞精确数量。
const SECTION_BLOCKS: Record<string, number[]> = {
  '1': [2, 2, 2, 2, 1, 2, 2, 2, 2, 1, 2, 1, 1, 1, 1, 1, 2, 1, 1, 2, 2, 2, 2, 3, 2, 2, 2],
  '2': [2, 2, 1, 4, 2, 2, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 1, 3, 2, 2, 4, 2, 3, 2, 3, 4, 4, 3],
  '3': [3, 2, 1, 2, 2, 2, 2, 2, 2, 2, 2, 1, 1, 2, 1, 2, 2, 2, 2, 1, 2, 1, 2, 2, 2, 1, 2, 2],
  '4': [2, 2, 1, 2, 1, 2, 2, 2, 2, 2, 1, 2, 1, 2, 2, 1, 2, 1, 2, 2, 2, 2, 1, 2, 1, 1],
  '5': [2, 1, 3, 3, 3, 1, 2, 2, 3, 3, 2, 2, 1, 2],
  '6': [2, 2, 2, 2, 1, 2, 1, 1, 1, 1, 2, 1, 2, 1, 1, 1, 1, 1, 1, 2, 1, 2, 2, 1, 1, 1, 2],
  '7': [2, 3, 1, 2, 3, 2, 1, 2, 2, 1, 1, 1, 1, 1, 2, 1, 1, 2, 1, 2, 1, 1, 3, 2, 1, 1, 1, 2, 2, 1, 2, 1],
  '8': [1, 1, 1, 1, 2, 1, 1, 1, 1, 2, 2, 1, 2, 1, 1, 1, 1, 1, 2, 1, 1, 1, 2, 2, 3, 3, 2, 2, 2],
  '9': [2, 1, 2, 1, 2, 2, 3, 3, 1, 3, 1, 3, 2, 1, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2, 3, 4, 4, 3, 4, 3, 2, 2, 2],
  '10': [2, 1, 2, 1, 3, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 1, 2, 1, 1, 1, 2, 2, 2, 3, 1],
  '11': [3, 4, 2, 4, 2, 2, 2, 2, 2, 1, 1, 1, 2, 3, 1, 2, 2, 1, 1, 3, 4, 1, 2, 2, 2, 3, 2, 2, 4],
  '12': [2, 1, 2, 1, 2, 1, 2, 1, 1, 2, 2, 1, 2, 2, 2, 2, 1, 2, 1, 1, 2, 1, 2, 1, 1, 2, 1, 2, 1, 1, 3],
  '13': [2, 2, 2, 2, 1, 2, 1, 1, 1, 1, 2, 1, 1, 1, 1, 1, 2, 2, 1, 1, 2, 2, 2, 1, 1, 1, 2, 2, 2, 2],
  '14': [2, 2, 2, 2, 1, 1, 2, 1, 1, 1, 2, 1, 1, 3, 1, 1, 2, 1, 1, 1, 1, 2, 2, 2, 2, 1, 2, 2, 1],
  '15': [3, 2, 1, 1, 1, 1, 2, 2, 1, 2, 1, 2, 2, 1, 1, 1, 1, 2, 1, 2, 1, 2, 2, 2, 1, 1, 3, 3, 2],
  '16': [4, 3, 4, 4, 3, 4, 4, 4, 4, 4, 4, 3],
  '17': [4, 3, 4, 4, 3, 3, 4, 4, 3, 2, 3, 2, 3],
  '18': [2, 2, 3, 1, 2, 2, 2, 2, 2, 1, 1, 2, 1, 3, 1, 1, 1, 3, 2, 1, 2, 2, 3, 3, 2, 2, 3, 2, 3],
  pujiang: [2, 1, 1, 1, 1],
  airport: [7, 18, 6, 16, 8, 19],
}

// 仅标记有公开运营实例支撑、可作为小交路或分段运营边界的中间站。
const TURNBACK_STATIONS: Record<string, string[]> = {
  '1': ['徐家汇', '上海南站'],
  '2': ['淞虹路', '广兰路'],
  '3': ['上海火车站', '虹口足球场', '长江南路'],
  '4': ['上海火车站', '海伦路'],
  '5': ['东川路', '萧塘'],
  '6': ['巨峰路', '高青路'],
  '7': ['祁华路', '上大路', '杨高南路'],
  '8': ['延吉中路', '东方体育中心'],
  '9': ['金吉路', '杨高中路', '佘山'],
  '10': ['新江湾城'],
  '11': ['南翔', '三林', '罗山路'],
  '12': ['虹梅路', '巨峰路'],
  '13': ['华鹏路'],
  '14': ['蓝天路'],
  '15': ['古浪路', '双柏路'],
  '16': ['惠南东'],
  '17': ['淀山湖大道'],
  '18': ['长江南路', '沈梅路'],
}

export function sectionBlockCounts(line: LineDef): number[] {
  const expected = line.loop ? line.stations.length : line.stations.length - 1
  const counts = SECTION_BLOCKS[line.id]
  if (counts?.length === expected) return counts
  return Array.from({ length: expected }, () => 2)
}

export function isTurnbackStation(lineId: string, stationName: string): boolean {
  return TURNBACK_STATIONS[lineId]?.includes(stationName) ?? false
}

export function turnbackStationIndexes(line: LineDef): number[] {
  return line.stations.flatMap((station, index) =>
    isTurnbackStation(line.id, station.name) ? [index] : [],
  )
}

// 两个及以上中间折返站时，在最外侧两站之间持续运行。
export function shortTurnBounds(line: LineDef): [number, number] | null {
  const stations = turnbackStationIndexes(line)
  return !line.loop && stations.length >= 2 ? [stations[0], stations[stations.length - 1]] : null
}

// 只有一个折返站时，区间车从距离较远的车库开至该站，再返回车库。
export function defaultPeakTurnbackStation(line: LineDef, dir: 0 | 1): number | null {
  const stationIdx = turnbackStationIndexes(line).at(-1)
  if (stationIdx === undefined) return null
  if (shortTurnBounds(line)) return dir === 0 ? stationIdx : null
  const distanceFromStart = stationIdx
  const distanceFromEnd = line.stations.length - 1 - stationIdx
  const serviceDir: 0 | 1 = distanceFromEnd <= distanceFromStart ? 0 : 1
  return dir === serviceDir ? stationIdx : null
}
