import type { Dir, TrainServicePlan } from './types'

export interface FirstTrainTrip {
  originIdx: number
  destinationIdx: number
  dir: Dir
  /** 从午夜起算的发车分钟。 */
  departMin: number
  kind: TrainServicePlan['kind']
}

// 工作日首班车起始站，时刻取自上海地铁公布的首末班车时刻表。
// 只保留 5:20 开班时尚未离开起始站的班次；更早发出的车不再补放。
// 支线终点不在本游戏线路上时，列车开到游戏内该方向的终点站。
export const FIRST_TRAINS: Record<string, FirstTrainTrip[]> = {
  '1': [
    { originIdx: 0, destinationIdx: 27, dir: 0, departMin: 5*60+30, kind: 'full' }, // 富锦路 05:30 → 莘庄
    { originIdx: 12, destinationIdx: 27, dir: 0, departMin: 5*60+30, kind: 'full' }, // 上海火车站 05:30 → 莘庄
    { originIdx: 27, destinationIdx: 0, dir: 1, departMin: 5*60+30, kind: 'full' }, // 莘庄 05:30 → 富锦路
  ],
  '2': [
    { originIdx: 0, destinationIdx: 30, dir: 0, departMin: 5*60+25, kind: 'full' }, // 蟠祥路·国家会计学院 05:25 → 浦东1号2号航站楼
    { originIdx: 19, destinationIdx: 0, dir: 1, departMin: 5*60+20, kind: 'full' }, // 龙阳路 05:20 → 蟠祥路·国家会计学院
    { originIdx: 22, destinationIdx: 0, dir: 1, departMin: 5*60+28, kind: 'full' }, // 广兰路 05:28 → 蟠祥路·国家会计学院
    { originIdx: 22, destinationIdx: 30, dir: 0, departMin: 6*60+0, kind: 'full' }, // 广兰路 06:00 → 浦东1号2号航站楼
    { originIdx: 30, destinationIdx: 0, dir: 1, departMin: 6*60+0, kind: 'full' }, // 浦东1号2号航站楼 06:00 → 蟠祥路·国家会计学院
  ],
  '3': [
    { originIdx: 0, destinationIdx: 28, dir: 0, departMin: 5*60+20, kind: 'full' }, // 江杨北路 05:20 → 上海南站
    { originIdx: 28, destinationIdx: 0, dir: 1, departMin: 5*60+20, kind: 'full' }, // 上海南站 05:20 → 江杨北路
  ],
  '4': [
    { originIdx: 0, destinationIdx: 0, dir: 0, departMin: 5*60+25, kind: 'loop' }, // 宜山路 05:25 → 宜山路
    { originIdx: 0, destinationIdx: 0, dir: 1, departMin: 5*60+25, kind: 'loop' }, // 宜山路 05:25 → 宜山路
  ],
  '5': [
    { originIdx: 0, destinationIdx: 14, dir: 0, departMin: 5*60+50, kind: 'full' }, // 莘庄 05:50 → 奉贤新城
    { originIdx: 14, destinationIdx: 0, dir: 1, departMin: 5*60+28, kind: 'full' }, // 奉贤新城 05:28 → 莘庄
  ],
  '6': [
    { originIdx: 0, destinationIdx: 27, dir: 0, departMin: 5*60+30, kind: 'full' }, // 港城路 05:30 → 东方体育中心
    { originIdx: 27, destinationIdx: 0, dir: 1, departMin: 5*60+30, kind: 'full' }, // 东方体育中心 05:30 → 港城路
  ],
  '7': [
    { originIdx: 0, destinationIdx: 32, dir: 0, departMin: 5*60+30, kind: 'full' }, // 美兰湖 05:30 → 花木路
    { originIdx: 5, destinationIdx: 32, dir: 0, departMin: 5*60+30, kind: 'full' }, // 祁华路 05:30 → 花木路
    { originIdx: 32, destinationIdx: 0, dir: 1, departMin: 5*60+30, kind: 'full' }, // 花木路 05:30 → 美兰湖
  ],
  '8': [
    { originIdx: 0, destinationIdx: 29, dir: 0, departMin: 5*60+30, kind: 'full' }, // 市光路 05:30 → 沈杜公路
    { originIdx: 29, destinationIdx: 0, dir: 1, departMin: 5*60+30, kind: 'full' }, // 沈杜公路 05:30 → 市光路
  ],
  '9': [
    { originIdx: 0, destinationIdx: 34, dir: 0, departMin: 5*60+30, kind: 'full' }, // 曹路 05:30 → 上海松江站
    { originIdx: 9, destinationIdx: 34, dir: 0, departMin: 5*60+30, kind: 'full' }, // 杨高中路 05:30 → 上海松江站
    { originIdx: 34, destinationIdx: 0, dir: 1, departMin: 5*60+40, kind: 'full' }, // 上海松江站 05:40 → 曹路
    { originIdx: 25, destinationIdx: 0, dir: 1, departMin: 5*60+40, kind: 'full' }, // 中春路 05:40 → 曹路
    { originIdx: 15, destinationIdx: 9, dir: 1, departMin: 5*60+47, kind: 'short' }, // 打浦桥 05:47 → 杨高中路
  ],
  '10': [
    { originIdx: 0, destinationIdx: 33, dir: 0, departMin: 5*60+25, kind: 'full' }, // 基隆路 05:25 → 虹桥火车站
    { originIdx: 33, destinationIdx: 0, dir: 1, departMin: 5*60+25, kind: 'full' }, // 虹桥火车站 05:25 → 基隆路
  ],
  '11': [
    { originIdx: 0, destinationIdx: 29, dir: 0, departMin: 5*60+45, kind: 'full' }, // 嘉定新城 05:45 → 迪士尼
    { originIdx: 3, destinationIdx: 29, dir: 0, departMin: 5*60+45, kind: 'full' }, // 南翔 05:45 → 迪士尼
    { originIdx: 26, destinationIdx: 0, dir: 1, departMin: 5*60+20, kind: 'full' }, // 罗山路 05:20 → 嘉定新城
    { originIdx: 29, destinationIdx: 0, dir: 1, departMin: 5*60+58, kind: 'full' }, // 迪士尼 05:58 → 嘉定新城
  ],
  '12': [
    { originIdx: 0, destinationIdx: 31, dir: 0, departMin: 5*60+30, kind: 'full' }, // 七莘路 05:30 → 金海路
    { originIdx: 16, destinationIdx: 31, dir: 0, departMin: 5*60+57, kind: 'full' }, // 曲阜路 05:57 → 金海路
    { originIdx: 31, destinationIdx: 0, dir: 1, departMin: 5*60+30, kind: 'full' }, // 金海路 05:30 → 七莘路
  ],
  '13': [
    { originIdx: 0, destinationIdx: 30, dir: 0, departMin: 5*60+30, kind: 'full' }, // 金运路 05:30 → 张江路
    { originIdx: 9, destinationIdx: 0, dir: 1, departMin: 6*60+12, kind: 'full' }, // 长寿路 06:12 → 金运路
    { originIdx: 30, destinationIdx: 0, dir: 1, departMin: 5*60+30, kind: 'full' }, // 张江路 05:30 → 金运路
  ],
  '14': [
    { originIdx: 0, destinationIdx: 29, dir: 0, departMin: 5*60+30, kind: 'full' }, // 封浜 05:30 → 桂桥路
    { originIdx: 29, destinationIdx: 0, dir: 1, departMin: 5*60+30, kind: 'full' }, // 桂桥路 05:30 → 封浜
  ],
  '15': [
    { originIdx: 0, destinationIdx: 29, dir: 0, departMin: 5*60+30, kind: 'full' }, // 顾村公园 05:30 → 紫竹高新区
    { originIdx: 29, destinationIdx: 0, dir: 1, departMin: 5*60+30, kind: 'full' }, // 紫竹高新区 05:30 → 顾村公园
  ],
  '16': [
    { originIdx: 0, destinationIdx: 12, dir: 0, departMin: 5*60+50, kind: 'full' }, // 龙阳路 05:50 → 滴水湖
    { originIdx: 6, destinationIdx: 0, dir: 1, departMin: 6*60+0, kind: 'full' }, // 新场 06:00 → 龙阳路
    { originIdx: 8, destinationIdx: 0, dir: 1, departMin: 6*60+0, kind: 'full' }, // 惠南 06:00 → 龙阳路
    { originIdx: 12, destinationIdx: 0, dir: 1, departMin: 6*60+0, kind: 'full' }, // 滴水湖 06:00 → 龙阳路
  ],
  '17': [
    { originIdx: 0, destinationIdx: 13, dir: 0, departMin: 5*60+30, kind: 'full' }, // 西岑 05:30 → 虹桥火车站
    { originIdx: 13, destinationIdx: 0, dir: 1, departMin: 6*60+0, kind: 'full' }, // 虹桥火车站 06:00 → 西岑
  ],
  '18': [
    { originIdx: 0, destinationIdx: 29, dir: 0, departMin: 5*60+55, kind: 'full' }, // 康文路 05:55 → 航头
    { originIdx: 5, destinationIdx: 29, dir: 0, departMin: 5*60+55, kind: 'full' }, // 长江南路 05:55 → 航头
    { originIdx: 18, destinationIdx: 29, dir: 0, departMin: 6*60+0, kind: 'full' }, // 龙阳路 06:00 → 航头
    { originIdx: 29, destinationIdx: 0, dir: 1, departMin: 5*60+30, kind: 'full' }, // 航头 05:30 → 康文路
  ],
  'pujiang': [
    { originIdx: 0, destinationIdx: 5, dir: 0, departMin: 5*60+30, kind: 'full' }, // 沈杜公路 05:30 → 汇臻路
  ],
}
