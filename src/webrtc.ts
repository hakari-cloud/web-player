/**
 * Hakari WebRTC playback engine.
 *
 * Talks the OvenMediaEngine WebRTC signalling protocol over WebSocket:
 *
 *   ── handshake ──────────────────────────────────────────────────
 *   client → server : { command: "request_offer" }
 *   server → client : {
 *       command: "offer",
 *       id: <number>,           // session id, echo back on every msg
 *       peer_id: <number>,
 *       sdp: <RTCSessionDescription>,
 *       candidates: <RTCIceCandidateInit[]>,   // trickle: may be empty
 *       ice_servers: <{ urls, username?, credential? }[]>
 *   }
 *   client → server : { command: "answer", id, peer_id, sdp }
 *   client ⇄ server : { command: "candidate", id, peer_id, candidates }
 *
 * Sub-second latency over a single peer connection — no LL-HLS buffering,
 * no playlists. Suitable for the demo-page low-latency engine path.
 *
 * Auth: when the URL carries CloudFront-style `?Policy=…&Signature=…&Key-Pair-Id=…`,
 * those are passed through as WebSocket query params; the edge router accepts
 * the same triple for WS upgrade as it does for HTTP playlists.
 */

import type { ErrorEvent, PlayerEventListener, PlayerEventName, PlayerEventMap } from './events'

export interface HakariWebRTCOptions {
  /** OME WebRTC playback URL.
   *
   *  Accepted shapes:
   *    `wss://stream.hakari.cloud/<orgSlug>/<streamKey>`
   *    `https://stream.hakari.cloud/<orgSlug>/<streamKey>` — auto-upgrades to wss
   *    `<orgSlug>/<streamKey>` (relative) — resolved against window.location
   *
   *  Auth: query string is preserved on the WS upgrade so signed-playback
   *  triples ride through. */
  src: string

  /** Start playback as soon as the peer connection is set up. Browsers
   *  block autoplay-with-sound — pair with `muted: true`. */
  autoplay?: boolean

  /** Mute on start. */
  muted?: boolean

  /** Force a specific transport. Defaults to OME's default (UDP).
   *  Set to 'tcp' for networks that block UDP. */
  transport?: 'udp' | 'tcp'

  /** Verbose console logging during the SDP/ICE handshake. */
  debug?: boolean
}

interface OmeOfferMessage {
  command: 'offer'
  id: number
  peer_id: number
  sdp: RTCSessionDescriptionInit
  candidates?: RTCIceCandidateInit[]
  /** Same list twice: `iceServers` is in the browser's shape, the older
   *  `ice_servers` names the user `user_name`. */
  iceServers?: RTCIceServer[]
  ice_servers?: Array<{ urls: string | string[]; username?: string; user_name?: string; credential?: string }>
  error?: string
}

interface OmeCandidateMessage {
  command: 'candidate'
  id: number
  peer_id: number
  candidates: RTCIceCandidateInit[]
}

interface OmeErrorMessage {
  command?: 'error'
  code?: number
  error?: string
}

type OmeMessage = OmeOfferMessage | OmeCandidateMessage | OmeErrorMessage

/** Media that has arrived and then stops for this long means the publisher
 *  dropped or the session died: open a new session. */
const NO_MEDIA_MS = 4000
/** Delays between those attempts, the last one repeating. */
const RECONNECT_MS = [500, 1000, 2000, 4000, 5000]
/** Report an error once the stream has been gone this long. */
const RECONNECT_GIVE_UP_MS = 120000

/** Vanilla WebRTC engine. Mirror-of-API with `HakariPlayer` where it
 *  makes sense (on/off/play/pause/destroy/live), but only emits the
 *  subset of events that apply to a single-peer playback session. */
export class HakariWebRTCPlayer {
  private readonly video: HTMLVideoElement
  private readonly opts: HakariWebRTCOptions
  private ws: WebSocket | null = null
  private pc: RTCPeerConnection | null = null
  private destroyed = false
  private sessionId = 0
  private peerId = 0
  /** Media has arrived at least once: from here on, failures reconnect. */
  private hadMedia = false
  private readyEmitted = false
  private lostSince = 0
  private attempts = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private mediaTimer: ReturnType<typeof setInterval> | null = null
  private readonly listeners: {
    [K in PlayerEventName]?: Set<PlayerEventListener<K>>
  } = {}

  constructor(video: HTMLVideoElement, opts: HakariWebRTCOptions) {
    if (!video || !(video instanceof HTMLVideoElement)) {
      throw new Error('HakariWebRTCPlayer: first argument must be an HTMLVideoElement')
    }
    if (!opts || typeof opts.src !== 'string' || opts.src.length === 0) {
      throw new Error('HakariWebRTCPlayer: options.src is required')
    }

    this.video = video
    this.opts = opts

    if (opts.muted) this.video.muted = true
    if (opts.autoplay) this.video.autoplay = true
    // WebRTC playback uses srcObject (a MediaStream) — playsinline keeps
    // the video tag inline rather than fullscreen-modal on iOS.
    this.video.playsInline = true
    this.video.setAttribute('playsinline', '')

    this.connect()
  }

  // ── public API ─────────────────────────────────────────────────

  play(): Promise<void> {
    return this.video.play()
  }

  pause(): void {
    this.video.pause()
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.closeSession()
    try { this.video.srcObject = null } catch { /* ignore */ }
    for (const k of Object.keys(this.listeners)) {
      delete (this.listeners as Record<string, unknown>)[k]
    }
  }

  on<K extends PlayerEventName>(event: K, listener: PlayerEventListener<K>): () => void {
    let bucket = this.listeners[event] as Set<PlayerEventListener<K>> | undefined
    if (!bucket) {
      bucket = new Set()
      this.listeners[event] = bucket as never
    }
    bucket.add(listener)
    return () => { bucket!.delete(listener) }
  }

  off<K extends PlayerEventName>(event: K, listener: PlayerEventListener<K>): void {
    (this.listeners[event] as Set<PlayerEventListener<K>> | undefined)?.delete(listener)
  }

  /** WebRTC is always live by definition — no playlist, no DVR. */
  get live(): boolean { return true }

  // ── internal ───────────────────────────────────────────────────

  private closeSession(): void {
    if (this.mediaTimer) clearInterval(this.mediaTimer)
    this.mediaTimer = null
    const { ws, pc } = this
    this.ws = null
    this.pc = null
    if (ws) {
      ws.onopen = ws.onerror = ws.onclose = ws.onmessage = null
      try { ws.close() } catch { /* ignore */ }
    }
    try { pc?.close() } catch { /* ignore */ }
  }

  /** A session failed. Before any media that is an error; after it, the
   *  publisher most likely dropped, so keep the last picture and try again. */
  private lost(details: string, message: string): void {
    if (this.destroyed || this.reconnectTimer) return
    if (!this.hadMedia) {
      this.emitFatal('NETWORK_ERROR', details, message)
      return
    }
    this.closeSession()
    const now = Date.now()
    if (!this.lostSince) this.lostSince = now
    if (now - this.lostSince > RECONNECT_GIVE_UP_MS) {
      this.emitFatal('NETWORK_ERROR', details, message)
      return
    }
    const delay = RECONNECT_MS[Math.min(this.attempts++, RECONNECT_MS.length - 1)]
    this.dbg('session lost:', details, '- reconnecting in', delay)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.connect()
    }, delay)
  }

  /** Watch that packets keep arriving on this session. */
  private watchMedia(): void {
    let packets = 0
    let since = Date.now()
    if (this.mediaTimer) clearInterval(this.mediaTimer)
    this.mediaTimer = setInterval(async () => {
      const pc = this.pc
      if (!pc) return
      let n = 0
      const stats = await pc.getStats().catch(() => null)
      stats?.forEach((s) => { if (s.type === 'inbound-rtp') n += s.packetsReceived || 0 })
      if (pc !== this.pc) return
      if (n > packets) {
        packets = n
        since = Date.now()
        this.hadMedia = true
        this.lostSince = 0
        this.attempts = 0
      } else if (this.hadMedia && Date.now() - since > NO_MEDIA_MS) {
        this.lost('no-media', 'The stream stopped')
      }
    }, 1000)
  }

  private connect(): void {
    const wsUrl = this.buildWsUrl(this.opts.src)
    this.dbg('connecting to', wsUrl)

    let ws: WebSocket
    try {
      ws = new WebSocket(wsUrl)
    } catch (e) {
      this.emitFatal('NETWORK_ERROR', 'ws-open-failed', (e as Error).message)
      return
    }
    this.ws = ws
    this.watchMedia()

    ws.onopen = () => {
      this.dbg('ws open, requesting offer')
      ws.send(JSON.stringify({ command: 'request_offer' }))
    }

    ws.onerror = (e) => {
      this.dbg('ws error', e)
      this.lost('ws-error', 'WebSocket failed')
    }

    ws.onclose = () => {
      this.dbg('ws closed')
      this.lost('ws-closed', 'The server closed the connection')
    }

    ws.onmessage = (event) => {
      let msg: OmeMessage
      try {
        msg = JSON.parse(typeof event.data === 'string' ? event.data : '')
      } catch {
        return
      }
      this.dbg('ws msg', msg.command)
      if (msg.command === 'offer') {
        this.handleOffer(msg).catch((err) => {
          if (this.ws !== ws) return
          if (this.hadMedia) this.lost('sdp-failed', (err as Error).message)
          else this.emitFatal('OTHER_ERROR', 'sdp-failed', (err as Error).message)
        })
      } else if (msg.command === 'candidate') {
        this.handleCandidate(msg).catch(() => { /* non-fatal */ })
      } else if (msg.command === 'error' || (!msg.command && msg.error)) {
        // A stream that is not live is answered with { code: 404, error } alone.
        this.lost('server-error', msg.error || `code ${msg.code}`)
      }
    }
  }

  private async handleOffer(msg: OmeOfferMessage): Promise<void> {
    if (msg.error) {
      this.lost('offer-error', msg.error)
      return
    }
    this.sessionId = msg.id
    this.peerId = msg.peer_id

    const pcConfig: RTCConfiguration = {}
    const ice: OmeOfferMessage['ice_servers'] = msg.iceServers?.length ? msg.iceServers : msg.ice_servers
    if (ice?.length) {
      pcConfig.iceServers = ice.map((s) => ({
        urls: s.urls,
        username: s.username ?? s.user_name,
        credential: s.credential,
      }))
    }
    if (this.opts.transport === 'tcp') {
      // No standard RTCConfiguration flag for "TCP only"; the URL/?transport=tcp
      // hint is handled server-side by OME, which only returns TCP candidates.
    }
    const pc = new RTCPeerConnection(pcConfig)
    this.pc = pc

    const wasPaused = this.video.paused
    let attached = false
    pc.ontrack = (e) => {
      this.dbg('ontrack', e.track.kind)
      // The first track delivers the MediaStream — subsequent tracks are
      // added to the same stream by the browser, so we only set srcObject
      // once.
      if (!attached) {
        attached = true
        this.video.srcObject = e.streams[0] ?? new MediaStream([e.track])
        if (this.hadMedia && !wasPaused) this.video.play().catch(() => { /* needs a click */ })
      }
    }

    pc.onicecandidate = (e) => {
      if (!e.candidate || !this.ws) return
      this.ws.send(JSON.stringify({
        command: 'candidate',
        id: this.sessionId,
        peer_id: this.peerId,
        candidates: [e.candidate.toJSON()],
      }))
    }

    pc.oniceconnectionstatechange = () => {
      this.dbg('ice state →', pc.iceConnectionState)
      if (pc.iceConnectionState === 'failed') {
        this.lost('ice-failed', 'ICE negotiation failed')
      }
    }

    await pc.setRemoteDescription(msg.sdp)
    if (msg.candidates) {
      for (const c of msg.candidates) {
        try { await pc.addIceCandidate(c) } catch { /* tolerate malformed */ }
      }
    }

    const answer = await pc.createAnswer()
    await pc.setLocalDescription(answer)
    this.ws?.send(JSON.stringify({
      command: 'answer',
      id: this.sessionId,
      peer_id: this.peerId,
      sdp: answer,
    }))

    // Once tracks land, browser fires 'playing' which we forward as ready.
    this.video.addEventListener('playing', () => this.emit('playing', undefined as never), { once: true })
    if (this.readyEmitted) return
    this.video.addEventListener('loadedmetadata', () => {
      this.readyEmitted = true
      this.emit('ready', {
        duration: null, // live, unknown
        live: true,
        levels: [], // WebRTC = one stream, no ladder
      })
    }, { once: true })
  }

  private async handleCandidate(msg: OmeCandidateMessage): Promise<void> {
    if (!this.pc) return
    for (const c of msg.candidates) {
      try { await this.pc.addIceCandidate(c) } catch { /* tolerate */ }
    }
  }

  private buildWsUrl(src: string): string {
    let url: URL
    try {
      url = new URL(src, typeof window !== 'undefined' ? window.location.href : 'https://stream.hakari.cloud')
    } catch {
      throw new Error(`HakariWebRTCPlayer: invalid src "${src}"`)
    }
    // http(s) → ws(s) — OME signals over the same host:port but as a WS upgrade.
    if (url.protocol === 'http:') url.protocol = 'ws:'
    else if (url.protocol === 'https:') url.protocol = 'wss:'
    if (this.opts.transport === 'tcp') {
      url.searchParams.set('transport', 'tcp')
    }
    return url.toString()
  }

  private emitFatal(type: string, details: string, message: string): void {
    const e: ErrorEvent = { fatal: true, type, details, message }
    this.emit('error', e)
  }

  private dbg(...args: unknown[]): void {
    if (this.opts.debug) console.log('[hakari/webrtc]', ...args)
  }

  private emit<K extends PlayerEventName>(event: K, data: PlayerEventMap[K]): void {
    if (this.destroyed) return
    const bucket = this.listeners[event] as Set<PlayerEventListener<K>> | undefined
    if (!bucket || bucket.size === 0) return
    for (const fn of Array.from(bucket)) {
      try { fn(data) } catch (e) {
        console.error('[hakari/webrtc] listener threw', e)
      }
    }
  }
}
