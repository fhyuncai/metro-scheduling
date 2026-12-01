import { initGame, stepSimulation } from '../src/game/engine'
import { LINES } from '../src/game/data'
import { trainOccupiedBlockIndexes } from '../src/game/signals'

const line = LINES.find((l) => l.id === '1')!
const s = initGame({ lineId: line.id, scenarioId: 'weekday' })
s.eventCooldownUntil = Infinity
for (let tick = 0; tick < 65000 && s.phase === 'playing'; tick++) {
  stepSimulation(s, 1)
  if (s.modal) s.modal = null
}
const st15 = s.signals.entries.filter((e) => e.stationIdx === 15 || e.stationIdx === 16 || e.stationIdx === 27)
console.log('entry signals:', st15.map((e) => `st${e.stationIdx} dir${e.dir} ${e.aspect} mode=${e.controlMode}`).join(' | '))
const dep = s.signals.departures.filter((e) => e.stationIdx >= 14 && e.stationIdx <= 16)
console.log('departures:', dep.map((e) => `st${e.stationIdx} dir${e.dir} ${e.aspect}`).join(' | '))
console.log('occupied dir0 blocks:', s.trains.filter(t=>t.dir===0).flatMap((t) => trainOccupiedBlockIndexes(s, t)).sort((a,b)=>a-b).join(','))
console.log('dir0 trains total:', s.trains.filter(t=>t.dir===0).length, 'dir1:', s.trains.filter(t=>t.dir===1).length)
// what is between 24.0 and 25.6 km?
for (const t of s.trains) if (t.pos >= 23000 && t.pos <= 25600) console.log(`#${t.num} pos=${t.pos.toFixed(0)} dir=${t.dir} state=${t.state}`)
