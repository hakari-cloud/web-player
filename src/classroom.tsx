import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
} from 'react'

import { HakariRoom, uid, type HakariRoomOptions, type RoomMessage, type RoomPoll } from './room'
import { ensureHakariCss } from './ui.css'
import { HakariPlayerUI, type HakariPlayerHandle, type HakariPlayerProps } from './ui-player'

export interface HakariClassroomProps extends Omit<HakariPlayerProps, 'overlay'> {
  /** The live class: server address and a function returning the viewer's
   *  class token. The token's role (student, moderator, teacher) decides
   *  which controls appear. Change `key` to move to another class. */
  room: Omit<HakariRoomOptions, 'videoTime'>
  /** Receives the connection, for building your own extras on it. */
  onRoom?: (room: HakariRoom) => void
}

type Act = (m: { t: string; [k: string]: unknown }) => Promise<boolean>

/** Education mode: the player with live chat and polls beside it. In
 *  fullscreen, polls appear over the video. */
export const HakariClassroom = forwardRef<HakariPlayerHandle, HakariClassroomProps>(
  function HakariClassroom({ room: roomOpts, onRoom, className, style, ...player }, ref) {
    const rootRef = useRef<HTMLDivElement | null>(null)
    const playerRef = useRef<HakariPlayerHandle | null>(null)
    const opts = useRef(roomOpts)
    opts.current = roomOpts
    const onRoomRef = useRef(onRoom)
    onRoomRef.current = onRoom

    const [room, setRoom] = useState<HakariRoom | null>(null)
    const [, redraw] = useState(0)
    const [tab, setTab] = useState<'chat' | 'polls'>('chat')
    const [seen, setSeen] = useState('') // id of the last poll looked at
    const [closedCard, setClosedCard] = useState('') // poll card closed over the video
    const [full, setFull] = useState(false)
    const [note, setNote] = useState('')

    useImperativeHandle(ref, () => playerRef.current!, [])
    useEffect(() => { ensureHakariCss() }, [])

    useEffect(() => {
      const r = new HakariRoom({
        url: roomOpts.url,
        getToken: () => opts.current.getToken(),
        videoTime: () => playerRef.current?.player()?.wallClock ?? null,
      })
      const offs = [r.on('change', () => redraw((n) => n + 1)), r.on('error', (e) => setNote(e.msg))]
      setRoom(r)
      onRoomRef.current?.(r)
      return () => { offs.forEach((off) => off()); r.close() }
    }, [roomOpts.url])

    useEffect(() => {
      const on = () => setFull(!!document.fullscreenElement && !!rootRef.current?.contains(document.fullscreenElement))
      document.addEventListener('fullscreenchange', on)
      return () => document.removeEventListener('fullscreenchange', on)
    }, [])

    const latest = room?.state.polls[room.state.polls.length - 1]
    const student = room?.me?.role === 'student'
    // A running poll has a timer on it, so bring students to it.
    useEffect(() => { if (student && latest?.phase === 'open') setTab('polls') }, [student, latest?.id]) // eslint-disable-line react-hooks/exhaustive-deps
    useEffect(() => { if (tab === 'polls' && latest) setSeen(latest.id) }, [tab, latest?.id]) // eslint-disable-line react-hooks/exhaustive-deps

    const act: Act = async (m) => {
      try { await room!.send(m); setNote(''); return true } catch (e) { setNote((e as { msg?: string }).msg ?? 'That did not work. Try again.'); return false }
    }

    const cardId = latest ? `${latest.id}:${latest.phase === 'revealed'}` : ''
    const onVideo = full && student && room && latest && closedCard !== cardId &&
      ((latest.phase === 'open' && !room.answers[latest.id]) || latest.phase === 'revealed')

    const vars = useMemo(() => {
      const t: Record<string, string> = {}
      const accent = player.theme?.accent ?? player.accentColor
      if (accent) t['--hakari-accent'] = accent
      return { ...t, ...style } as CSSProperties
    }, [player.theme, player.accentColor, style])

    return (
      <div ref={rootRef} className={'hakari-class ' + (className ?? '')} style={vars}>
        <div className="hakari-class-layout">
          <div className="hakari-class-video">
            <HakariPlayerUI
              {...player}
              ref={playerRef}
              overlay={onVideo ? (
                <div className="hakari-class-over">
                  <button className="hakari-class-x" aria-label="Close" onClick={() => setClosedCard(cardId)}>×</button>
                  <PollCard room={room} poll={latest} act={act} />
                </div>
              ) : null}
            />
          </div>
          <aside className="hakari-class-side">
            <div className="hakari-class-tabs" role="tablist">
              <button role="tab" aria-selected={tab === 'chat'} onClick={() => setTab('chat')}>Chat</button>
              <button role="tab" aria-selected={tab === 'polls'} onClick={() => setTab('polls')}>
                Polls{latest && seen !== latest.id ? <span className="hakari-class-dot" aria-label="new" /> : null}
              </button>
              <span className="hakari-class-online">{room && room.status === 'live' && room.state.online ? `${room.state.online} here` : ''}</span>
            </div>
            {room && room.status !== 'live' && (
              <p className="hakari-class-status" role="status">
                {room.status === 'refused' ? room.refused : room.status === 'connecting' ? 'Joining the class…' : 'Reconnecting…'}
              </p>
            )}
            {room && (tab === 'chat' ? <Chat room={room} act={act} /> : <Polls room={room} act={act} />)}
            {note && <p className="hakari-class-note" role="alert">{note}<button aria-label="Dismiss" onClick={() => setNote('')}>×</button></p>}
          </aside>
        </div>
      </div>
    )
  },
)

// ── chat ──────────────────────────────────────────────────────────────

function Chat({ room, act }: { room: HakariRoom; act: Act }) {
  const { chat, settings, muted } = room.state
  const staff = !!room.me && room.me.role !== 'student'
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const box = useRef<HTMLDivElement | null>(null)
  const stick = useRef(true)
  const lastId = chat[chat.length - 1]?.id
  // Follow new messages unless the reader scrolled up.
  useLayoutEffect(() => { const b = box.current; if (b && stick.current) b.scrollTop = b.scrollHeight }, [lastId, chat.length])

  const off = !staff && settings.chatMode === 'off'
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    const t = text.trim()
    if (!t || busy) return
    setBusy(true)
    stick.current = true
    if (await act({ t: 'chat', text: t })) setText('')
    setBusy(false)
  }
  return (
    <>
      <div
        className="hakari-class-scroll" ref={box} tabIndex={0} role="log" aria-label="Messages"
        onScroll={(e) => { const b = e.currentTarget; stick.current = b.scrollHeight - b.scrollTop - b.clientHeight < 40 }}
      >
        {chat.length === 0 && <p className="hakari-class-empty">No messages yet.</p>}
        {chat.map((c) => <Message key={c.id} c={c} staff={staff} muted={!!muted[c.user]} act={act} />)}
      </div>
      {staff && (
        <div className="hakari-class-row hakari-class-modes">
          <select
            aria-label="Who sees messages" value={settings.chatMode}
            onChange={(e) => void act({ t: 'settings', settings: { ...settings, chatMode: e.target.value } })}
          >
            <option value="open">Chat: everyone</option>
            <option value="ask">Chat: to teacher</option>
            <option value="off">Chat: off</option>
          </select>
          <select
            aria-label="Slow mode" value={settings.slowSec}
            onChange={(e) => void act({ t: 'settings', settings: { ...settings, slowSec: +e.target.value } })}
          >
            {[...new Set([0, 5, 15, 30, 60, settings.slowSec])].sort((a, b) => a - b).map((s) => <option key={s} value={s}>{s ? `Slow: ${s} s` : 'No slow mode'}</option>)}
          </select>
        </div>
      )}
      <form className="hakari-class-row" onSubmit={submit}>
        <input
          value={text} onChange={(e) => setText(e.target.value)} maxLength={500} disabled={off} aria-label="Message" autoComplete="off"
          placeholder={off ? 'Chat is off' : !staff && settings.chatMode === 'ask' ? 'Ask the teacher' : 'Message'}
        />
        <button className="hakari-class-main" disabled={off || busy || !text.trim()}>Send</button>
      </form>
    </>
  )
}

function Message({ c, staff, muted, act }: { c: RoomMessage; staff: boolean; muted: boolean; act: Act }) {
  return (
    <div className="hakari-class-msg">
      <b>{c.name}</b>
      {c.role !== 'student' && <span className="hakari-class-tag">{c.role === 'teacher' ? 'Teacher' : 'Moderator'}</span>}
      {c.aud === 'staff' && <span className="hakari-class-tag">Private</span>}
      <span className="hakari-class-text">{c.text}</span>
      {staff && (
        <span className="hakari-class-tools">
          <button onClick={() => void act({ t: 'chat.delete', target: c.id })}>Delete</button>
          {c.role === 'student' && <button onClick={() => void act({ t: muted ? 'unmute' : 'mute', target: c.user })}>{muted ? 'Unmute' : 'Mute'}</button>}
        </span>
      )}
    </div>
  )
}

// ── polls ─────────────────────────────────────────────────────────────

function Polls({ room, act }: { room: HakariRoom; act: Act }) {
  const { polls } = room.state
  const teacher = room.me?.role === 'teacher'
  const running = polls.some((p) => p.phase === 'open' || p.phase === 'closing')
  // The form gives way to the last results once there are any.
  const [making, setMaking] = useState(false)
  return (
    <div className="hakari-class-scroll">
      {teacher && !running && (making || polls.length === 0
        ? <PollMaker act={act} onSent={() => setMaking(false)} />
        : <button className="hakari-class-main" onClick={() => setMaking(true)}>New poll</button>)}
      {polls.length === 0 && !teacher && <p className="hakari-class-empty">Polls from the teacher appear here.</p>}
      {[...polls].reverse().map((p) => <PollCard key={p.id} room={room} poll={p} act={act} />)}
    </div>
  )
}

const PHASES = { open: '', closing: 'Collecting last answers', closed: 'Closed', revealed: 'Results' }

function PollCard({ room, poll: p, act }: { room: HakariRoom; poll: RoomPoll; act: Act }) {
  const [picked, setPicked] = useState<string[]>([])
  const [num, setNum] = useState('')
  const [, tick] = useState(0)
  const timed = p.phase === 'open' && !!p.duration
  useEffect(() => {
    if (!timed) return
    const t = setInterval(() => tick((n) => n + 1), 250)
    return () => clearInterval(t)
  }, [timed])

  const role = room.me?.role
  const mine = room.answers[p.id]
  const sending = room.pending[p.id]
  const left = room.timeLeft(p)
  const can = role === 'student' && !mine && !sending && p.phase === 'open' && left !== 0
  const chosen = mine?.choice ?? sending?.choice ?? picked
  const correct = p.key && mine && (p.type === 'integer'
    ? mine.value! >= p.key.min! && mine.value! <= p.key.max!
    : [...(mine.choice ?? [])].sort().join() === [...(p.key.options ?? [])].sort().join())

  const pick = (id: string) => {
    if (p.type !== 'multi') return room.answer(p.id, { choice: [id] })
    setPicked((v) => (v.includes(id) ? v.filter((x) => x !== id) : [...v, id]))
  }
  return (
    <section className="hakari-class-poll">
      <header>
        <b>{p.q}</b>
        <span className={'hakari-class-time' + (left !== null && left <= 5 ? ' low' : '')}>
          {left === null ? PHASES[p.phase ?? 'open'] : left ? `${left} s` : "Time's up"}
        </span>
      </header>
      {p.options?.map((o) => {
        const n = p.counts?.[o.id] ?? 0
        const pct = p.counts && p.total ? Math.round((100 * n) / p.total) : 0
        const right = !!p.key?.options?.includes(o.id)
        const on = chosen.includes(o.id)
        return (
          <button
            key={o.id} type="button" disabled={!can} aria-pressed={on} onClick={() => pick(o.id)}
            className={'hakari-class-opt' + (on ? ' picked' : '') + (right ? ' right' : '')}
          >
            {p.counts && <i style={{ width: `${pct}%` }} />}
            <span>{o.text}</span>
            <em>{right ? '✓ ' : ''}{p.counts ? `${pct}%` : ''}</em>
          </button>
        )
      })}
      {can && p.type === 'multi' && (
        <button className="hakari-class-main" disabled={!picked.length} onClick={() => room.answer(p.id, { choice: picked })}>Submit</button>
      )}
      {can && p.type === 'integer' && (
        <form className="hakari-class-row" onSubmit={(e) => { e.preventDefault(); if (/^-?\d{1,15}$/.test(num.trim())) room.answer(p.id, { value: +num }) }}>
          <input value={num} onChange={(e) => setNum(e.target.value)} type="number" step={1} required placeholder="Your answer" aria-label="Your answer" />
          <button className="hakari-class-main">Submit</button>
        </form>
      )}
      {p.type === 'integer' && p.key && (
        <p className="hakari-class-good">Correct answer: {p.key.min === p.key.max ? p.key.min : `${p.key.min} to ${p.key.max}`}</p>
      )}
      {sending ? <p>Sending your answer…</p>
        : p.phase === 'revealed' && mine && p.key ? <p className={correct ? 'hakari-class-good' : 'hakari-class-bad'}>{correct ? 'Correct' : 'Not correct'}{p.type === 'integer' ? `: you answered ${mine.value}` : ''}</p>
        : mine ? <p>Answer saved{p.type === 'integer' ? `: ${mine.value}` : ''}</p>
        : null}
      {role && role !== 'student' && (
        <footer>
          <span>{p.total ?? 0} answered</span>
          {role === 'teacher' && p.phase === 'open' && <button onClick={() => void act({ t: 'poll.close', pollId: p.id })}>End now</button>}
          {role === 'teacher' && p.phase === 'closed' && <button className="hakari-class-main" onClick={() => void act({ t: 'poll.reveal', pollId: p.id })}>Show results</button>}
        </footer>
      )}
    </section>
  )
}

function PollMaker({ act, onSent }: { act: Act; onSent: () => void }) {
  const [type, setType] = useState<RoomPoll['type']>('single')
  const [q, setQ] = useState('')
  const [opts, setOpts] = useState(['', '', '', ''])
  const [right, setRight] = useState<number[]>([])
  const [min, setMin] = useState('')
  const [max, setMax] = useState('')
  const [secs, setSecs] = useState('30')
  const [marks, setMarks] = useState('4')
  const [negative, setNegative] = useState('1')
  const [auto, setAuto] = useState(true)
  const [busy, setBusy] = useState(false)

  const int = (s: string) => (/^-?\d{1,15}$/.test(s.trim()) ? +s : undefined)
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    const options = opts.map((text, i) => ({ id: 'abcdefghij'[i]!, text: text.trim(), i })).filter((o) => o.text)
    const vote = type === 'vote'
    const poll: RoomPoll = {
      id: uid(), type, q, duration: Math.max(0, Math.trunc(+secs) || 0), autoReveal: auto, liveResults: vote,
      ...(vote ? {} : { marks: Math.max(0, +marks || 0), negative: Math.max(0, +negative || 0) }),
      ...(type === 'integer' ? { key: { min: int(min), max: int(max) } } : { options: options.map(({ id, text }) => ({ id, text })) }),
      ...(type === 'single' || type === 'multi' ? { key: { options: options.filter((o) => right.includes(o.i)).map((o) => o.id) } } : {}),
    }
    setBusy(true)
    if (await act({ t: 'poll.open', poll })) return onSent()
    setBusy(false)
  }
  return (
    <form className="hakari-class-poll" onSubmit={submit}>
      <select aria-label="Poll type" value={type} onChange={(e) => { setType(e.target.value as RoomPoll['type']); setRight([]) }}>
        <option value="single">One correct answer</option>
        <option value="multi">Several correct answers</option>
        <option value="integer">Number answer</option>
        <option value="vote">Vote, no correct answer</option>
      </select>
      <textarea rows={2} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Question" aria-label="Question" maxLength={1000} />
      {type === 'integer' ? (
        <div className="hakari-class-row">
          <input type="number" step={1} value={min} onChange={(e) => setMin(e.target.value)} placeholder="Correct number" aria-label="Correct number" />
          <input type="number" step={1} value={max} onChange={(e) => setMax(e.target.value)} placeholder="Up to (optional)" aria-label="Up to, optional" />
        </div>
      ) : (
        <>
          {opts.map((o, i) => (
            <div className="hakari-class-row" key={i}>
              {type !== 'vote' && (
                <input
                  type={type === 'single' ? 'radio' : 'checkbox'} name="hakari-right" checked={right.includes(i)} aria-label={`Option ${i + 1} is correct`} title="Correct answer"
                  onChange={(e) => setRight(type === 'single' ? [i] : e.target.checked ? [...right, i] : right.filter((x) => x !== i))}
                />
              )}
              <input value={o} onChange={(e) => setOpts(opts.map((x, j) => (j === i ? e.target.value : x)))} placeholder={`Option ${i + 1}`} aria-label={`Option ${i + 1}`} maxLength={300} />
            </div>
          ))}
          {opts.length < 10 && <button type="button" onClick={() => setOpts([...opts, ''])}>Add option</button>}
        </>
      )}
      <div className="hakari-class-row hakari-class-nums">
        <label>Seconds<input type="number" min={0} max={3600} value={secs} onChange={(e) => setSecs(e.target.value)} /></label>
        {type !== 'vote' && <label>Marks<input type="number" min={0} step="any" value={marks} onChange={(e) => setMarks(e.target.value)} /></label>}
        {type !== 'vote' && <label>Negative<input type="number" min={0} step="any" value={negative} onChange={(e) => setNegative(e.target.value)} /></label>}
      </div>
      <label className="hakari-class-check"><input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} />Show results when it ends</label>
      <button className="hakari-class-main" disabled={busy}>Send poll</button>
    </form>
  )
}
