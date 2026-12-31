/** Connection to a live class: chat and polls. No UI and no dependencies;
 *  `<HakariClassroom>` is the ready-made interface on top of it.
 *
 *    const room = new HakariRoom({ url, getToken, videoTime: () => player.wallClock })
 *    room.on('change', () => render(room.state))
 */

export type RoomRole = 'student' | 'moderator' | 'teacher'
export type RoomStatus = 'connecting' | 'live' | 'reconnecting' | 'refused'

export interface RoomMessage {
  id: string
  ts: number
  /** Public id of the sender, for muting. Not your own user id. */
  user: string
  name: string
  role: RoomRole
  text: string
  /** `staff` = only teachers and moderators can see it. */
  aud?: string
}

export interface RoomPollKey { options?: string[]; min?: number; max?: number }

export interface RoomPoll {
  id: string
  type: 'single' | 'multi' | 'vote' | 'integer'
  q: string
  options?: { id: string; text: string }[]
  /** Seconds; absent = open until the teacher ends it. */
  duration?: number
  marks?: number
  negative?: number
  partial?: boolean
  autoReveal?: boolean
  liveResults?: boolean
  phase?: 'open' | 'closing' | 'closed' | 'revealed'
  openedAt?: number
  total?: number
  counts?: Record<string, number>
  /** The correct answer. Students only get it once results are shown. */
  key?: RoomPollKey
}

export interface RoomAnswer { choice?: string[]; value?: number }

export interface RoomState {
  seq: number
  chat: RoomMessage[]
  polls: RoomPoll[]
  settings: { chatMode: 'open' | 'ask' | 'off'; slowSec: number }
  muted: Record<string, boolean>
  online: number
}

export interface HakariRoomOptions {
  /** Class server address, `wss://…/v1/ws`. */
  url: string
  /** Returns the class token your backend signed. Called again on every
   *  reconnect, so return a fresh one if the old one may have expired. */
  getToken: () => string | Promise<string>
  /** Wall-clock ms of the frame on screen (`player.wallClock`), or null.
   *  Students see a poll when their video reaches it. */
  videoTime?: () => number | null
}

export interface RoomError { code?: string; msg: string }

interface Waiter { resolve: () => void; reject: (e: RoomError) => void }
type Events = { change: void; error: RoomError }

export class HakariRoom {
  state: RoomState = emptyState()
  me: { user: string; role: RoomRole } | null = null
  status: RoomStatus = 'connecting'
  /** Why the class refused this viewer, when `status` is `refused`. */
  refused: string | null = null
  /** This viewer's confirmed answers, by poll id. */
  answers: Record<string, RoomAnswer> = {}
  /** Answers not confirmed by the server yet. They are resent until they are. */
  pending: Record<string, RoomAnswer & { cid: string }> = {}

  private ws: WebSocket | null = null
  private waiting = new Map<string, Waiter>()
  private due: any[] = [] // poll events the video hasn't reached yet
  private shownAt: Record<string, number> = {} // when this viewer first saw each poll
  private listeners: { [K in keyof Events]: Set<(v: Events[K]) => void> } = { change: new Set(), error: new Set() }
  private tries = 0
  private offset = 0 // server clock minus local clock
  private closed = false
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  private timers: ReturnType<typeof setInterval>[]

  constructor(private readonly opts: HakariRoomOptions) {
    this.timers = [setInterval(() => this.release(), 200), setInterval(() => this.resend(), 3000)]
    void this.connect()
  }

  on<K extends keyof Events>(name: K, fn: (v: Events[K]) => void): () => void {
    this.listeners[name].add(fn)
    return () => { this.listeners[name].delete(fn) }
  }

  /** Send a chat message. Rejects with `{ msg }` when the class refuses it. */
  sendChat(text: string): Promise<void> { return this.send({ t: 'chat', text }) }

  /** Any other request: `poll.open`, `poll.close`, `poll.reveal`,
   *  `chat.delete`, `mute`, `unmute`, `settings`. The server checks the role. */
  send(m: { t: string; [k: string]: unknown }): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.ws?.readyState !== 1 || this.status !== 'live') return reject({ msg: 'Reconnecting. Try again in a moment.' })
      const cid = uid()
      this.waiting.set(cid, { resolve, reject })
      setTimeout(() => this.settle(cid, { msg: 'No reply from the class. Try again.' }), 8000)
      this.ws.send(JSON.stringify({ ...m, cid }))
    })
  }

  /** Answer a poll. Only the first answer counts. */
  answer(pollId: string, a: RoomAnswer): void {
    if (this.answers[pollId] || this.pending[pollId]) return
    this.pending[pollId] = { ...a, cid: uid() }
    this.resend()
    this.emit('change', undefined)
  }

  /** Seconds this viewer has left, or null when the poll has no timer. */
  timeLeft(p: RoomPoll): number | null {
    if (!p.duration || p.phase !== 'open') return null
    const start = this.shownAt[p.id] ?? (p.openedAt ?? 0) - this.offset
    return Math.max(0, Math.ceil((start + p.duration * 1000 - Date.now()) / 1000))
  }

  close(): void {
    this.closed = true
    this.timers.forEach(clearInterval)
    clearTimeout(this.retryTimer)
    this.failWaiting()
    this.ws?.close()
  }

  // ── connection ──────────────────────────────────────────────────

  private async connect(): Promise<void> {
    let token: string
    try { token = await this.opts.getToken() } catch { return this.retry() }
    if (this.closed) return
    const ws = (this.ws = new WebSocket(this.opts.url))
    ws.onopen = () => ws.send(JSON.stringify({ t: 'hello', token, since: this.state.seq }))
    ws.onmessage = (e) => { if (this.ws === ws && !this.closed) this.receive(JSON.parse(e.data)) }
    ws.onclose = (e) => {
      if (this.ws !== ws || this.closed) return
      this.failWaiting()
      if (this.refused) { this.status = 'refused'; this.emit('change', undefined); return }
      this.retry(e.reason === 'moving')
    }
  }

  // Random waits, so a whole class doesn't return in the same instant.
  private retry(quick = false): void {
    if (this.closed) return
    this.status = 'reconnecting'
    this.emit('change', undefined)
    const cap = quick ? 1000 : Math.min(15000, 1000 * 2 ** this.tries++)
    this.retryTimer = setTimeout(() => void this.connect(), cap * (0.3 + 0.7 * Math.random()))
  }

  private receive(m: any): void {
    switch (m.t) {
      case 'welcome':
        this.me = { user: m.user, role: m.role }
        this.status = 'live'
        this.tries = 0
        break
      case 'state':
        this.state = { ...emptyState(), ...m.state, chat: m.state.chat ?? [], polls: m.state.polls ?? [], muted: m.state.muted ?? {} }
        this.due = []
        break
      case 'mine':
        Object.assign(this.answers, m.answers)
        for (const id in m.answers) delete this.pending[id]
        this.resend()
        break
      case 'frame':
        if (m.seq !== this.state.seq + 1) {
          if (m.seq > this.state.seq + 1) this.ws?.close() // come back and catch up
          return
        }
        this.state.seq = m.seq
        for (const e of m.ev) {
          this.offset = e.ts - Date.now()
          if (e.t.startsWith('poll.') && this.me?.role === 'student') this.due.push(e)
          else this.apply(e)
        }
        this.release()
        break
      case 'answered':
        this.answers[m.pollId] = m.answer
        delete this.pending[m.pollId]
        break
      case 'ack':
        this.settle(m.cid)
        break
      case 'err':
        if (m.code === 'bad_token') this.refused = m.msg
        // A lasting refusal ends the answer; a passing one is resent.
        if (m.pollId && m.code !== 'unavailable' && m.code !== 'too_fast') delete this.pending[m.pollId]
        if (!this.settle(m.cid, m)) this.emit('error', { code: m.code, msg: m.msg })
        break
    }
    this.emit('change', undefined)
  }

  private settle(cid: string, err?: RoomError): boolean {
    const w = this.waiting.get(cid)
    if (!w) return false
    this.waiting.delete(cid)
    if (err) w.reject(err)
    else w.resolve()
    return true
  }

  private failWaiting(): void {
    for (const cid of [...this.waiting.keys()]) this.settle(cid, { msg: 'Connection lost. Try again.' })
  }

  private resend(): void {
    if (this.status !== 'live' || this.ws?.readyState !== 1) return
    for (const id in this.pending) this.ws.send(JSON.stringify({ t: 'answer', pollId: id, ...this.pending[id] }))
  }

  private emit<K extends keyof Events>(name: K, v: Events[K]): void {
    for (const fn of this.listeners[name]) fn(v)
  }

  // ── events ──────────────────────────────────────────────────────

  /** Show poll changes when this viewer's video reaches them. */
  private release(): void {
    if (!this.due.length) return
    const at = this.opts.videoTime?.() ?? null
    let n = 0
    while (this.due.length && (at === null || this.due[0].ts <= at)) { this.apply(this.due.shift()); n++ }
    if (n) this.emit('change', undefined)
  }

  private apply(e: any): void {
    const s = this.state
    const patch = (v: Partial<RoomPoll>) => { s.polls = s.polls.map((p) => (p.id === e.pollId ? { ...p, ...v } : p)) }
    const tally = { total: e.total || 0, counts: e.counts || {} }
    switch (e.t) {
      case 'chat': s.chat = [...s.chat, e].slice(-200); break
      case 'chat.delete': s.chat = s.chat.filter((c) => c.id !== e.id); break
      case 'mute': s.muted = { ...s.muted, [e.user]: true }; break
      case 'unmute': s.muted = { ...s.muted, [e.user]: false }; break
      case 'settings': s.settings = e.settings; break
      case 'presence': s.online = e.n || 0; break
      case 'poll.open':
        this.shownAt[e.poll.id] = Date.now()
        s.polls = [...s.polls.filter((p) => p.id !== e.poll.id), { ...e.poll }]
        break
      case 'poll.key': patch({ key: e.key }); break
      case 'poll.tally': patch(tally); break
      case 'poll.close': patch({ phase: 'closing' }); break
      case 'poll.final': patch({ phase: 'closed', total: e.total || 0 }); break
      case 'poll.reveal': patch({ phase: 'revealed', key: e.key, ...tally }); break
    }
  }
}

function emptyState(): RoomState {
  return { seq: 0, chat: [], polls: [], settings: { chatMode: 'open', slowSec: 0 }, muted: {}, online: 0 }
}

/** `crypto.randomUUID` needs https; a test page on plain http must work too. */
export function uid(): string {
  const b = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
}
