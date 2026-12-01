import { useEffect } from 'react'
import { useGame } from './game/useGame'
import Home from './components/Home'
import TopBar from './components/TopBar'
import Board from './components/Board'
import StatsBar from './components/StatsBar'
import EventBanner from './components/EventBanner'
import EventModal from './components/EventModal'
import EventLogModal from './components/EventLogModal'
import StrategyModal from './components/StrategyModal'
import Summary from './components/Summary'
import OperationsPanel from './components/OperationsPanel'

export default function App() {
  const { state: s, dispatch, saveFailed } = useGame()

  const phase = s.phase
  useEffect(() => {
    if (phase !== 'playing') return
    const onKey = (e: KeyboardEvent) => {
      if (e.code === 'Space') {
        e.preventDefault()
        dispatch({ type: 'togglePause' })
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [phase, dispatch])

  if (s.phase === 'home') {
    return <Home onStart={(cfg) => dispatch({ type: 'start', cfg })} />
  }

  return (
    <div className="app">
      <TopBar s={s} dispatch={dispatch} />
      {saveFailed && <div role="status" className="ticker">无法保存本机进度，请勿刷新或关闭页面</div>}
      <div className="ticker" key={s.log.length}>
        {s.lastMsg || '调度台就绪，等待指令'}
      </div>
      {s.phase === 'playing' && (
        <>
          <OperationsPanel s={s} dispatch={dispatch} />
          <Board s={s} dispatch={dispatch} />
          <EventBanner s={s} dispatch={dispatch} />
          <StatsBar s={s} />
        </>
      )}
      {s.modal?.kind === 'event' && <EventModal s={s} dispatch={dispatch} />}
      {s.modal?.kind === 'eventLog' && <EventLogModal s={s} dispatch={dispatch} />}
      {s.modal?.kind === 'strategy' && <StrategyModal s={s} dispatch={dispatch} />}
      {s.phase === 'summary' && <Summary s={s} dispatch={dispatch} />}
    </div>
  )
}
