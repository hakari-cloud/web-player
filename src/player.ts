import Hls, { type ErrorData, type ManifestParsedData, type ManifestLoadedData, type LevelSwitchedData, type LevelLoadedData, type LevelDetails } from 'hls.js'
import type {
  ErrorEvent,
  PlayerAudioTrack,
  PlayerSubtitleTrack,
  PlayerEventListener,
  PlayerEventMap,
  PlayerEventName,
  PlayerLevel,
} from './events'
import { DrmError, setupClearKey, type HakariDrmOptions } from './drm'
import { HAKARI_THUMB_LABEL, pickThumbnailAt, type Thumbnail } from './thumbnails'

export interface HakariPlayerOptions {
  /** Playback URL. Already-signed (token in query string) — the player
   *  doesn't fetch tickets on your behalf. After the first hit lands and
   *  the edge sets the `hakariPlayback` cookie, child requests inherit
   *  auth automatically as long as `withCredentials` is on. */
  src: string

  /** Start playback as soon as the manifest parses. Defaults to false.
   *  Browsers block autoplay with sound — pair with `muted: true`. */
  autoplay?: boolean

  /** Mute on start. Defaults to false. */
  muted?: boolean

  /** Enable LL-HLS partial-segment playback (`#EXT-X-PART`, blocking
   *  reload). Defaults to true. Safe to leave on for static VOD too —
   *  hls.js auto-falls-back when the playlist has no parts. */
  lowLatency?: boolean

  /** Send cookies on every media request. Required for Hakari's signed-
   *  playback cookie flow (the master URL has a token, the edge sets a
   *  scoped cookie, child requests must carry it back). Defaults to true.
   *  Set to false only if you're playing fully public content from a
   *  server that rejects credentialed CORS. */
  withCredentials?: boolean

  /** Verbose hls.js logging to console. Useful while integrating. */
  debug?: boolean

  /** Optional WebVTT URL for sprite-based scrub thumbnails. Hakari's
   *  transcoder writes this as `thumbnails.vtt` next to the master
   *  playlist; pass it here and the player attaches a hidden metadata
   *  track. Use `getThumbnailAt(time)` to look up a tile. */
  thumbnailVtt?: string

  /** Prefer hls.js over the browser's native HLS implementation, even
   *  when both are available. Defaults to true — gives us consistent
   *  quality control / ABR events / EME hooks across Chrome, Firefox,
   *  Edge, AND Safari. Set to false to use native HLS where the browser
   *  reports support (Safari + iOS WebKit) — wins hardware decode and
   *  battery, loses our quality menu (no JS API for variant list).
   *
   *  Note: Chrome desktop reports `'maybe'` for HLS but doesn't really
   *  play it the way Safari does, so flipping this to false on Chrome
   *  silently breaks playback. Don't override unless you know what
   *  browser you're targeting. */
  overrideNative?: boolean

  /** Target live latency in seconds — how far behind the live edge the
   *  player aims to play. hls.js will gently speed up playback (up to
   *  `maxLiveSyncPlaybackRate`) to maintain this. Defaults:
   *    - LL-HLS (`lowLatency: true`):  `{ target: 4, max: 6 }`
   *    - Classic HLS:                  `{ target: 15, max: 20 }`
   *  `target` becomes hls.js's `liveSyncDuration`; `max` becomes
   *  `liveMaxLatencyDuration`. Tighter targets risk stalls on poor
   *  networks — keep both within the protocol's natural floor (3s
   *  for LL-HLS, ~10s for classic HLS). */
  liveLatency?: { target: number; max: number }

  /** Play a DRM-protected stream. See `HakariDrmOptions`. */
  drm?: HakariDrmOptions

  /** Override the underlying hls.js config. Merged on top of the player's
   *  defaults — escape hatch only, prefer dedicated options above. */
  hlsConfig?: Partial<ConstructorParameters<typeof Hls>[0]>
}

const DEFAULT_LL_LATENCY = { target: 4, max: 6 }
const DEFAULT_HLS_LATENCY = { target: 15, max: 20 }
const LIVE_EDGE_CHECK_MS = 1000

/** After a live stream ends, the edge serves the stream's recording on the
 *  same URLs (there can be a few seconds of 404s first). Wait this long
 *  before each attempt to reopen the source; give up after the last one. */
const STREAM_END_RETRY_MS = [3000, 4000, 6000, 8000, 12000]
/** Live playback standing still this long while the stream goes on has lost its
 *  place (e.g. hls.js drops the slate's init segment when an encoder drops):
 *  jump to the live edge instead of waiting for data that will not come. */
const LIVE_STUCK_MS = 4000
/** A viewer following live who ends up this many times `liveLatency.max`
 *  behind is taken back to live, at most once per LIVE_REJOIN_MS. */
const LIVE_LAG_FACTOR = 1.5
const LIVE_REJOIN_MS = 15_000
/** A recovered live session must play this long before the retry budget resets. */
const STABLE_LIVE_MS = 20000
/** Retries (with these delays) for transient fatal manifest errors (5xx, timeouts). */
const MANIFEST_RETRY_MS = [1000, 2000, 4000]
/** Before any media playlist has loaded, liveness is unknown: a live URL can
 *  404 for a few seconds right after go-live while the first segments are
 *  produced. Re-request the manifest with these delays (≈15 s) before `error`. */
const INITIAL_RETRY_MS = [1000, 2000, 3000, 4000, 5000]

/** Audio-track ids for dubbed languages offered before switching to the delayed dub master. */
const DUB_ID_BASE = 1000

export class HakariPlayer {
  private readonly video: HTMLVideoElement
  private opts: HakariPlayerOptions
  private hls: Hls | null = null
  private destroyed = false
  private isLive = false
  private liveLatencyConfig: { target: number; max: number } = DEFAULT_HLS_LATENCY
  private liveEdgeTimer: ReturnType<typeof setInterval> | null = null
  private lastAtEdge = false
  private closeDrm: (() => void) | null = null

  /** Per hls.js session: `ready` is emitted once the first media playlist has
   *  loaded, because only the media playlist says whether the source is live. */
  private readyEmitted = false
  private parsedLevels: ReturnType<typeof toPublicLevels> = []
  /** Latest live media playlist (for latency: edge + age − currentTime). */
  private liveDetails: LevelDetails | null = null

  /** Stream-ended recovery: reopening the source after a live session failed. */
  private recovering = false
  private recoveryAttempts = 0
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null
  private stableTimer: ReturnType<typeof setTimeout> | null = null
  private endedEmitted = false
  private lastRecoveryStatus: number | undefined
  private mediaRecoveries = 0
  private readonly listeners: {
    [K in PlayerEventName]?: Set<PlayerEventListener<K>>
  } = {}

  /** Last `X-Deny-Reason` header seen on a failing media response. Stashed
   *  so the next emitted error event can include it without forcing the
   *  caller to dig through hls.js internals. */
  private lastDenyReason: string | undefined

  /** Live dubbing advertised by the low-latency master, and whether this viewer switched to it. */
  private dubOffer: { langs: Array<{ lang: string; label: string }>; master: string; delaySec: number } | null = null
  private dubMode = false
  private pendingDubLang: string | null = null
  private liveSrc: string | null = null

  constructor(video: HTMLVideoElement, opts: HakariPlayerOptions) {
    if (!video || !(video instanceof HTMLVideoElement)) {
      throw new Error('HakariPlayer: first argument must be an HTMLVideoElement')
    }
    if (!opts || typeof opts.src !== 'string' || opts.src.length === 0) {
      throw new Error('HakariPlayer: options.src is required')
    }

    this.video = video
    this.opts = opts

    const withCreds = opts.withCredentials !== false
    if (withCreds) {
      // Required for the Safari native-HLS path (otherwise it fetches
      // segments without cookies even when the page is credentialed).
      this.video.crossOrigin = 'use-credentials'
    }
    if (opts.muted) this.video.muted = true
    if (opts.autoplay) {
      this.video.autoplay = true
      // Safari on iPhone never acts on the attribute for a recording: it waits
      // at "metadata" until play is asked for, so it sat on its first frame.
      this.video.addEventListener('loadedmetadata', () => {
        if (!this.destroyed && this.video.paused) void this.video.play().catch(() => {})
      }, { once: true })
    }

    this.attachThumbnailTrack()
    this.attach()
  }

  /** Inject a hidden metadata `<track>` for the sprite-thumbnail VTT.
   *  The browser parses cues for us; `getThumbnailAt` reads from there.
   *  No-op when `thumbnailVtt` isn't set.
   *
   *  CF-auth inheritance: when the playback `src` carries the
   *  CloudFront-style triple (?Policy=…&Signature=…&Key-Pair-Id=…)
   *  for Hakari's signed-playback bootstrap, the same triple has to
   *  ride on the thumbnail VTT request — otherwise the <track> fetch
   *  races the master fetch and hits the edge BEFORE the Set-Cookie
   *  has landed in the browser, and the VTT 404s. Policy's Resource
   *  pattern uses a wildcard covering the whole stream/VOD path, so
   *  reusing the triple across child URLs is correct (and exactly
   *  what CF customers do). If the customer already signed
   *  thumbnailVtt themselves, we leave it alone. */
  private attachThumbnailTrack(): void {
    let url = this.opts.thumbnailVtt
    if (!url) return

    const srcAuth = extractCfAuthFromUrl(this.opts.src)
    const vttHasAuth = /[?&]Policy=/.test(url) || /\/s\/[^/]+\//.test(url)
    if (srcAuth && !vttHasAuth) {
      url += (url.includes('?') ? '&' : '?') + srcAuth
    }
    // Path-signed src (https://host/s/<token>/…): give an unsigned VTT on the
    // same host the same /s/<token> prefix.
    const pathToken = /^(https?:\/\/[^/]+)\/s\/([^/]+)\//.exec(this.opts.src)
    if (pathToken && !vttHasAuth) {
      const origin = pathToken[1] ?? "", token = pathToken[2] ?? ""
      if (url.startsWith(origin + '/')) url = `${origin}/s/${token}${url.slice(origin.length)}`
    }

    // Avoid duplicate tracks if a caller re-uses the same video element.
    for (let i = 0; i < this.video.querySelectorAll('track').length; i++) {
      const t = this.video.querySelectorAll('track')[i] as HTMLTrackElement | undefined
      if (t && t.label === HAKARI_THUMB_LABEL) return
    }
    const track = document.createElement('track')
    track.kind = 'metadata'
    track.label = HAKARI_THUMB_LABEL
    track.src = url
    track.default = true
    this.video.appendChild(track)
    // Browsers leave metadata tracks in `disabled` mode by default even
    // when `default` is set; `disabled` means cues are not surfaced to
    // JS (track.track.cues stays null). We need `hidden` so the cues
    // load and getThumbnailAt() can find them — `showing` would also
    // work but it's only meaningful for caption-style tracks.
    if (track.track) track.track.mode = 'hidden'
  }

  // ── lifecycle ──────────────────────────────────────────────────

  private attach(): void {
    const { src } = this.opts
    const withCreds = this.opts.withCredentials !== false
    const overrideNative = this.opts.overrideNative !== false

    // Path priority depends on `overrideNative` (default true). When
    // true: prefer hls.js wherever MSE is available, fall back to
    // native only when MSE isn't there. This is what video.js / JW /
    // Mux / Bitmovin all do — fixes Chrome's misleading
    // canPlayType('application/vnd.apple.mpegurl') = 'maybe' (Chrome
    // reports vague HLS support but doesn't actually play it like
    // Safari does). When false: prefer native HLS where supported
    // (Safari hardware decode), fall back to hls.js elsewhere.
    const tryNative = (): boolean => {
      if (this.video.canPlayType('application/vnd.apple.mpegurl')) {
        this.video.src = src
        this.bindNativeEvents(/* native: */ true)
        return true
      }
      return false
    }

    if (!overrideNative && tryNative()) return

    if (!Hls.isSupported()) {
      // MSE unavailable — last resort to native (Safari path when
      // overrideNative is on and MSE somehow not supported, or any
      // other browser without MSE).
      if (overrideNative && tryNative()) return
      this.emit('error', {
        fatal: true,
        type: 'INIT_ERROR',
        details: 'mse-unsupported',
        message: 'Media Source Extensions are not available in this browser',
      })
      return
    }

    this.bindNativeEvents(/* native: */ false)
    if (this.opts.drm) void this.startProtected(this.opts.drm, src, withCreds)
    else this.startHls(src, withCreds)
  }

  /** The key must be in place before the first encrypted segment is appended. */
  private async startProtected(drm: HakariDrmOptions, src: string, withCreds: boolean): Promise<void> {
    try {
      const close = await setupClearKey(this.video, drm.clearkey)
      if (this.destroyed) { close(); return }
      this.closeDrm = close
    } catch (e) {
      const err = e instanceof DrmError ? e : new DrmError('keySystemError', (e as Error).message)
      this.emit('error', {
        fatal: true,
        type: 'keySystemError',
        details: err.details,
        message: err.message,
        ...(err.status ? { status: err.status } : {}),
      })
      return
    }
    this.startHls(src, withCreds)
  }

  /** Create the hls.js instance for `src` (also used to switch to the delayed dub master and back). */
  private startHls(src: string, withCreds: boolean): void {
    const lowLatency = this.opts.lowLatency !== false
    const latency = this.opts.liveLatency
      || (lowLatency ? DEFAULT_LL_LATENCY : DEFAULT_HLS_LATENCY)

    const hls = new Hls({
      enableWorker: true,
      lowLatencyMode: lowLatency,
      // hls.js maintains the live latency itself once these are set:
      // playback speeds up (up to maxLiveSyncPlaybackRate) when the user
      // falls behind `liveMaxLatencyDuration`, and re-syncs to
      // `liveSyncDuration` of the live edge. That's the "stick to live"
      // behavior — we just need to seek to the live edge once via
      // goLive() and hls.js takes over.
      // LL-HLS: let hls.js follow the playlist's PART-HOLD-BACK unless the
      // site asked for a target. Forcing liveSyncDuration 4 /
      // liveMaxLatencyDuration 6 made hls.js seek back to the live edge each
      // time latency crossed 6 s (where these playlists sit), emptying the
      // buffer: ~45 stalls in 40 s on a signed live stream (2026-12-26).
      ...(lowLatency && !this.opts.liveLatency
        ? {}
        : { liveSyncDuration: latency.target, liveMaxLatencyDuration: latency.max }),
      maxLiveSyncPlaybackRate: 1.05,
      debug: !!this.opts.debug,
      xhrSetup: signedXhrSetup(src, withCreds),
      ...(this.opts.hlsConfig || {}),
    })
    this.hls = hls
    // hlsConfig overrides win inside hls.js, so measure "at live edge"
    // against the values hls.js is actually using.
    const hc = (this.opts.hlsConfig || {}) as { liveSyncDuration?: number; liveMaxLatencyDuration?: number }
    this.liveLatencyConfig = {
      target: typeof hc.liveSyncDuration === 'number' ? hc.liveSyncDuration : latency.target,
      max: typeof hc.liveMaxLatencyDuration === 'number' ? hc.liveMaxLatencyDuration : latency.max,
    }
    this.readyEmitted = false
    this.initialRetries = 0
    this.parsedLevels = []
    this.liveDetails = null
    this.lastAtEdge = false
    this.mediaRecoveries = 0

    // Ignore events from a session we've already replaced or stopped
    // (stream-ended recovery and error handling destroy it asynchronously).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const own = <A extends any[]>(fn: (...args: A) => void) => (...args: A) => { if (this.hls === hls) fn(...args) }
    hls.on(Hls.Events.MANIFEST_PARSED, own(this.onManifestParsed))
    hls.on(Hls.Events.LEVEL_LOADED, own(this.onLevelLoaded))
    hls.on(Hls.Events.LEVEL_SWITCHED, own(this.onLevelSwitched))
    hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, own(this.onAudioTracks))
    hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, own(this.onAudioTracks))
    hls.on(Hls.Events.MANIFEST_LOADED, own(this.onManifestLoaded))
    hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, own(this.onSubtitleTracks))
    hls.on(Hls.Events.SUBTITLE_TRACK_SWITCH, own(this.onSubtitleTracks))
    hls.on(Hls.Events.ERROR, own(this.onHlsError))

    hls.loadSource(src)
    hls.attachMedia(this.video)
  }

  private bindNativeEvents(native: boolean): void {
    const fwd = (name: 'playing' | 'pause' | 'ended') => () => this.emit(name, undefined as never)
    this.video.addEventListener('playing', fwd('playing'))
    this.video.addEventListener('pause', fwd('pause'))
    this.video.addEventListener('ended', fwd('ended'))
    this.video.addEventListener('playing', () => { this.mediaRecoveries = 0 })
    this.video.addEventListener('play', () => {
      if (this.destroyed || !this.isLive || this.hasPlayed) return
      // A player that sat loaded but paused holds the moment it loaded at.
      // The first press of Play means "watch live", not that moment.
      this.hasPlayed = true
      if (this.computeLatency() > this.liveLatencyConfig.target + 1) this.goLive()
    })
    this.video.addEventListener('pause', () => { if (!this.video.ended) this.followingLive = false })
    this.video.addEventListener('seeking', () => {
      // Scrubbing back is a choice to watch the past; near the edge is live.
      const l = this.computeLatency()
      if (Number.isFinite(l)) this.followingLive = l <= this.liveLatencyConfig.max
    })
    if (native) {
      // Native HLS (Safari with overrideNative: false): no playlist events,
      // so liveness comes from the element — live streams report Infinity.
      this.video.addEventListener('loadedmetadata', () => {
        if (this.readyEmitted) return
        this.readyEmitted = true
        const live = this.video.duration === Infinity
        this.isLive = live
        this.emit('ready', { duration: live || !Number.isFinite(this.video.duration) ? null : this.video.duration, live, levels: [] })
        if (live) this.startLiveEdgeMonitor()
      })
    }
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.stopLiveEdgeMonitor()
    this.clearRecoveryTimers()
    if (this.hls) {
      try { this.hls.destroy() } catch { /* ignore */ }
      this.hls = null
    }
    this.closeDrm?.()
    this.closeDrm = null
    // Don't touch video element — caller owns it. Strip src so the
    // browser stops any in-flight fetches.
    try { this.video.removeAttribute('src'); this.video.load() } catch { /* ignore */ }
    // Drop listener sets so accidental late emits don't fire.
    for (const k of Object.keys(this.listeners)) {
      delete (this.listeners as Record<string, unknown>)[k]
    }
  }

  // ── public API ─────────────────────────────────────────────────

  play(): Promise<void> {
    return this.video.play()
  }

  pause(): void {
    this.video.pause()
  }

  /** Switch quality. `'auto'` re-enables ABR; a number pins to the level
   *  with that height (no-op if no level matches). */
  setQuality(height: number | 'auto'): void {
    if (!this.hls) return
    // `nextLevel`, not `currentLevel`: currentLevel switches immediately by
    // dropping the forward buffer and aborting the fragment in flight, so
    // every manual switch stalled ~1 s ("buffer ran out"). nextLevel keeps
    // playing what is buffered and switches at the next fragment boundary.
    if (height === 'auto') {
      this.hls.nextLevel = -1
      return
    }
    const idx = this.hls.levels.findIndex((l) => l.height === height)
    if (idx >= 0) this.hls.nextLevel = idx
  }

  /** Audio renditions: the original soundtrack plus any dubbed languages.
   *  On a live stream with live dubbing, the dubbed languages are listed too
   *  (ids from DUB_ID_BASE): picking one moves this viewer to the stream's
   *  delayed dub master (~a minute behind live), and picking Original there
   *  returns to low-latency live. */
  get audioTracks(): PlayerAudioTrack[] {
    if (!this.hls) return []
    const real = this.hls.audioTracks.map((t, i) => ({ id: i, name: t.name, language: t.lang || undefined, default: !!t.default }))
    if (this.dubMode || !this.dubOffer) return real
    const original = real.length ? real.slice(0, 1).map((t) => ({ ...t, name: 'Original' })) : [{ id: 0, name: 'Original', language: undefined, default: true }]
    return [...original, ...this.dubOffer.langs.map((d, i) => ({ id: DUB_ID_BASE + i, name: d.label, language: d.lang, default: false }))]
  }

  /** Index of the playing audio track (-1 before the manifest loads). */
  get audioTrack(): number {
    if (!this.hls) return -1
    return this.dubOffer && !this.dubMode ? 0 : this.hls.audioTrack
  }

  /** Switch to another audio rendition (e.g. a dubbed language). */
  setAudioTrack(id: number): void {
    if (!this.hls) return
    if (this.dubOffer && !this.dubMode && id >= DUB_ID_BASE) {
      const d = this.dubOffer.langs[id - DUB_ID_BASE]
      if (d) this.switchToDub(d.lang)
      return
    }
    if (this.dubMode && this.liveSrc) {
      const t = this.hls.audioTracks[id]
      if (t && !t.lang?.length && /original/i.test(t.name)) {
        // Back to low-latency live with the original audio.
        this.switchSource(this.liveSrc, false, null)
        return
      }
    }
    if (id >= 0 && id < this.hls.audioTracks.length) this.hls.audioTrack = id
  }

  /** Delayed live dub offered by the manifest (EXT-X-SESSION-DATA), if any. */
  get liveDub(): { languages: Array<{ lang: string; label: string }>; delaySec: number; active: boolean } | null {
    return this.dubOffer ? { languages: this.dubOffer.langs, delaySec: this.dubOffer.delaySec, active: this.dubMode } : null
  }

  private switchToDub(lang: string): void {
    if (!this.dubOffer) return
    const src = this.opts.src
    const dubSrc = src.replace(/[^/?#]+(\?[^#]*)?$/, (_m, q) => `${this.dubOffer!.master}${q || ''}`)
    this.liveSrc = this.liveSrc || src
    this.switchSource(dubSrc, true, lang)
  }

  private switchSource(src: string, dub: boolean, lang: string | null): void {
    if (this.destroyed) return
    const wasPlaying = !this.video.paused
    this.stopLiveEdgeMonitor()
    if (this.hls) {
      try { this.hls.destroy() } catch { /* ignore */ }
      this.hls = null
    }
    this.opts = { ...this.opts, src }
    this.dubMode = dub
    this.pendingDubLang = lang
    if (!dub) this.liveSrc = null
    this.startHls(src, this.opts.withCredentials !== false)
    if (wasPlaying) void this.video.play().catch(() => {})
    this.onAudioTracks()
  }

  private onManifestLoaded = (_evt: unknown, data: ManifestLoadedData): void => {
    const sd = (data?.sessionData || {}) as unknown as Record<string, { VALUE?: string }>
    const offer = sd['cloud.hakari.dub']?.VALUE
    if (offer && !this.dubMode) {
      const langs = offer.split('|').map((p) => {
        const i = p.indexOf(':')
        return { lang: i > 0 ? p.slice(0, i) : p, label: i > 0 ? p.slice(i + 1) : p }
      }).filter((d) => /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(d.lang))
      const master = sd['cloud.hakari.dub.master']?.VALUE || 'llhls-dub.m3u8'
      this.dubOffer = langs.length && /^[A-Za-z0-9_.-]+\.m3u8$/.test(master)
        ? { langs, master, delaySec: Number(sd['cloud.hakari.dub.delay']?.VALUE) || 60 }
        : null
    }
  }

  /** Subtitle renditions listed in the manifest (live captions, VOD subtitle tracks). */
  get subtitleTracks(): PlayerSubtitleTrack[] {
    return this.hls ? this.hls.subtitleTracks.map((t, i) => ({ id: i, name: t.name, language: t.lang || undefined, default: !!t.default })) : []
  }

  /** Index of the showing subtitle track, -1 when off. */
  get subtitleTrack(): number {
    return this.hls && this.hls.subtitleDisplay ? this.hls.subtitleTrack : -1
  }

  /** Show a subtitle track, or pass -1 to turn subtitles off. */
  setSubtitleTrack(id: number): void {
    if (!this.hls) return
    if (id < 0 || id >= this.hls.subtitleTracks.length) {
      this.hls.subtitleTrack = -1
      this.hls.subtitleDisplay = false
    } else {
      this.hls.subtitleDisplay = true
      this.hls.subtitleTrack = id
    }
    this.onSubtitleTracks()
  }

  /** Available levels (matches the most recent `levelparsed` payload). */
  get levels(): PlayerLevel[] {
    return this.hls ? toPublicLevels(this.hls.levels) : []
  }

  /** Sprite tile covering `time` (seconds). Returns null when:
   *    - no `thumbnailVtt` was configured
   *    - the VTT hasn't finished loading
   *    - `time` falls outside the cue range (e.g. live edge of a stream
   *      whose recorder hasn't written that frame yet).
   *  Render with an `<img src={t.src}>` clipped to `(t.x, t.y, t.w, t.h)`,
   *  or as a `background-image` with `background-position: -t.x -t.y`. */
  getThumbnailAt(time: number): Thumbnail | null {
    const vttUrl = this.opts.thumbnailVtt || null
    return pickThumbnailAt(this.video, vttUrl, time)
  }

  /** True when ABR is in control, false when a level is pinned. */
  get autoQuality(): boolean {
    return this.hls ? this.hls.autoLevelEnabled : true
  }

  /** Wall-clock time (ms) of the frame on screen, or null when the stream
   *  carries no clock or isn't live. Education mode uses it to show a poll
   *  when each viewer's video reaches it. */
  get wallClock(): number | null {
    if (!this.isLive) return null
    const t = this.hls
      ? this.hls.playingDate?.getTime()
      : (this.video as HTMLVideoElement & { getStartDate?: () => Date }).getStartDate?.().getTime()! + this.video.currentTime * 1000
    return t !== undefined && Number.isFinite(t) ? t : null
  }

  /** True only for live streams (LL-HLS / HLS without #EXT-X-ENDLIST). */
  get live(): boolean {
    return this.isLive
  }

  /** Current latency from the live edge in seconds. NaN before the
   *  player knows the live edge (pre-manifest or non-live source). */
  get liveLatency(): number {
    return this.isLive ? this.computeLatency() : NaN
  }

  /** True when current playback is within `liveLatency.max` of the live
   *  edge — i.e. "watching live". The UI uses this to render the
   *  pulsing red Live badge instead of the gray "Go live" button. */
  get atLiveEdge(): boolean {
    if (!this.isLive) return false
    const l = this.computeLatency()
    return Number.isFinite(l) ? l <= this.liveLatencyConfig.max : true
  }

  /** Jump to the live edge and let hls.js maintain target latency from
   *  there. Safe to call when not live (no-op). After this fires, hls.js
   *  auto-speeds-up if the viewer falls behind `liveMaxLatencyDuration`
   *  via `maxLiveSyncPlaybackRate` (1.05× by default) — that's the
   *  "stick to live" behavior. */
  goLive(): void {
    if (!this.isLive) return
    if (this.hls && this.hls.liveSyncPosition != null && Number.isFinite(this.hls.liveSyncPosition)) {
      this.video.currentTime = this.hls.liveSyncPosition
    } else {
      // Native HLS — seek to the seekable end minus a hair so we don't
      // immediately stall waiting on the next segment.
      const seekable = this.video.seekable
      if (seekable.length > 0) {
        const end = seekable.end(seekable.length - 1)
        this.video.currentTime = Math.max(0, end - 1)
      }
    }
    this.video.play().catch(() => {})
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

  // ── internal: hls.js bridge ────────────────────────────────────

  private onManifestParsed = (_evt: unknown, data: ManifestParsedData): void => {
    // Successful parse — reset the transient-retry budget.
    this.networkRetries = 0
    const levels = toPublicLevels(data.levels)
    this.parsedLevels = levels
    this.emit('levelparsed', { levels })
    // `ready` waits for the first media playlist (onLevelLoaded): a
    // multivariant playlist can't say whether the source is live, and
    // hls.js doesn't set a `live` flag on MANIFEST_PARSED for one.
  }

  private onLevelLoaded = (_evt: unknown, data: LevelLoadedData): void => {
    const details = data?.details
    if (!details) return
    if (details.live) this.liveDetails = details

    if (!this.readyEmitted) {
      this.readyEmitted = true
      const live = !!details.live
      const recovered = this.recovering
      this.isLive = live
      if (recovered) {
        this.recovering = false
        if (this.resumeAfterRecovery) {
          this.resumeAfterRecovery = false
          this.video.play().catch(() => {})
        }
        this.clearRecoveryTimers()
        if (!live && !this.endedEmitted) {
          // The live session died on timeouts/5xx and came back as the
          // recording: it ended after all.
          this.endedEmitted = true
          this.emit('streamended', { reason: 'recording' })
        }
        if (live) {
          // Back live (still running, or restarted). Keep the retry budget
          // until it has played for a while so a flapping edge can't loop us.
          this.stableTimer = setTimeout(() => {
            this.stableTimer = null
            this.recoveryAttempts = 0
            this.endedEmitted = false
          }, STABLE_LIVE_MS)
        } else {
          this.recoveryAttempts = 0
        }
      }
      const total = Number.isFinite(details.totalduration) && details.totalduration > 0
        ? Math.round(details.totalduration * 1000) / 1000
        : null
      const videoDur = Number.isFinite(this.video.duration) && this.video.duration > 0 ? this.video.duration : null
      this.emit('ready', {
        duration: live ? null : (total ?? videoDur),
        live,
        levels: this.parsedLevels.length ? this.parsedLevels : this.levels,
      })
      // Poll for live-edge drift so the UI can flip its "Live" affordance
      // to "Go live" when the viewer falls behind (manual seek,
      // pause-then-resume, network stall).
      if (live) this.startLiveEdgeMonitor()
      return
    }

    // Same session, same URL: a live playlist that turns into a finished
    // one means the stream ended (the edge now serves the recording, or
    // the origin closed the playlist). Reopen to play the recording.
    if (this.isLive && !details.live) this.handleLiveFailure('ended', 'playlist-ended')
  }

  private resumeAfterRecovery = false
  /** Has this player ever been started? */
  private hasPlayed = false
  /** Watching live, as opposed to having paused or scrubbed back. */
  private followingLive = true
  private lastRejoin = 0

  /** hls.js speeds up to regain a few seconds, but a long network stall
   *  leaves playback further behind than it ever tries to regain. */
  private rejoinIfLagging(latency: number): void {
    const now = Date.now()
    if (latency <= this.liveLatencyConfig.max) this.followingLive = this.followingLive || !this.video.paused
    if (!this.followingLive || this.video.paused || !this.hasPlayed) return
    if (latency <= this.liveLatencyConfig.max * LIVE_LAG_FACTOR || now - this.lastRejoin < LIVE_REJOIN_MS) return
    this.lastRejoin = now
    this.goLive()
  }

  private stuckAt = -1
  private stuckSince = 0

  private checkStuck(): void {
    const { hls, video } = this
    const now = Date.now()
    if (!hls || video.paused || video.currentTime !== this.stuckAt || video.currentTime === 0) {
      this.stuckAt = video.currentTime
      this.stuckSince = now
      return
    }
    const edge = hls.liveSyncPosition
    if (now - this.stuckSince < LIVE_STUCK_MS || edge == null || edge < video.currentTime + 1) return
    this.stuckSince = now
    hls.stopLoad()
    hls.startLoad(edge)
    video.currentTime = edge
  }

  private startLiveEdgeMonitor(): void {
    if (this.liveEdgeTimer) return
    this.liveEdgeTimer = setInterval(() => {
      if (this.destroyed || !this.isLive) return
      this.checkStuck()
      const latency = this.computeLatency()
      this.rejoinIfLagging(latency)
      const atEdge = Number.isFinite(latency)
        ? latency <= this.liveLatencyConfig.max
        : true // not enough info yet — assume live
      if (atEdge !== this.lastAtEdge) {
        this.lastAtEdge = atEdge
        this.emit('livesync', { atEdge, latency })
      }
    }, LIVE_EDGE_CHECK_MS)
  }

  private stopLiveEdgeMonitor(): void {
    if (this.liveEdgeTimer) {
      clearInterval(this.liveEdgeTimer)
      this.liveEdgeTimer = null
    }
  }

  private computeLatency(): number {
    if (!this.hls) {
      // Native HLS path — derive from seekable.end.
      const seekable = this.video.seekable
      if (seekable.length === 0) return NaN
      return Math.max(0, seekable.end(seekable.length - 1) - this.video.currentTime)
    }
    // Same estimate hls.js's latency controller uses: the live edge is the
    // end of the last segment/part plus the time since that playlist was
    // loaded; latency is how far playback sits behind it.
    const d = this.liveDetails
    if (!d || !d.live) return NaN
    const edge = d.edge + d.age
    if (!Number.isFinite(edge) || this.video.readyState === 0) return NaN
    return Math.max(0, edge - this.video.currentTime)
  }

  private onSubtitleTracks = (): void => {
    if (!this.hls) return
    this.emit('subtitletracks', { tracks: this.subtitleTracks, current: this.subtitleTrack })
  }

  private onAudioTracks = (): void => {
    if (!this.hls) return
    if (this.dubMode && this.pendingDubLang && this.hls.audioTracks.length) {
      const idx = this.hls.audioTracks.findIndex((t) => t.lang === this.pendingDubLang)
      this.pendingDubLang = null
      if (idx >= 0 && this.hls.audioTrack !== idx) {
        this.hls.audioTrack = idx
        return // AUDIO_TRACK_SWITCHED re-emits
      }
    }
    this.emit('audiotracks', { tracks: this.audioTracks, current: this.hls.audioTrack })
  }

  private onLevelSwitched = (_evt: unknown, data: LevelSwitchedData): void => {
    if (!this.hls) return
    const level = this.hls.levels[data.level]
    if (!level) return
    this.emit('qualitychange', {
      height: level.height,
      bitrate: level.bitrate,
      auto: this.hls.autoLevelEnabled,
    })
  }

  // hls.js fires non-fatal errors constantly (404 on a single segment,
  // timeout on a part fetch, etc.) and retries/switches levels itself. We
  // act on fatals (plus a live playlist that stops parsing):
  //
  //   401 / 403 (any playlist or segment)  →  `error` now, with `status`
  //     and the edge's `X-Deny-Reason` as `denyReason`. Retrying an
  //     expired or missing token can't succeed.
  //   Session was live (or is reopening after a live failure):
  //     404 / 410 / playlist parse error / live→finished playlist
  //       →  `streamended`, then reopen the source with back-off
  //          (STREAM_END_RETRY_MS) to pick up the recording.
  //     other fatal network errors (5xx, timeouts, offline)
  //       →  reopen silently with the same back-off; `streamended` only if
  //          what comes back is the recording.
  //     Budget spent  →  `error` (`details: 'streamEnded'`).
  //   Never live (VOD, or a live URL that isn't up):
  //     404 / 410  →  `error` now.
  //     other manifest failures  →  reload the manifest, 3 tries, then `error`.
  //     other level/segment failures  →  restart loading, 3 tries, then `error`.
  //   Media errors  →  hls.js recoverMediaError, twice, then `error`.
  private networkRetries = 0
  /** Per-session budget for INITIAL_RETRY_MS; not reset by a manifest parse,
   *  so a master that loads while its variants 404 can't loop forever. */
  private initialRetries = 0
  private retryTimer: ReturnType<typeof setTimeout> | null = null

  private onHlsError = (_evt: unknown, data: ErrorData): void => {
    // hls.js's typing for `response` doesn't include headers, but the
    // XHR that failed is reachable via networkDetails.
    const denyReason = readDenyReason(data)
    if (denyReason) this.lastDenyReason = denyReason
    const status = readResponseCode(data)
    const D = Hls.ErrorDetails
    const liveContext = this.isLive || this.recovering

    if (status === 401 || status === 403) {
      if (!data.fatal && !isPlaylistError(data.details)) return // hls.js may still switch level
      this.failWith(data, status, denyReason)
      return
    }

    if (liveContext && data.type !== Hls.ErrorTypes.MEDIA_ERROR) {
      // A live playlist that can't merge with the previous one usually means
      // the same URL now serves the recording (media sequence restarts at 0).
      if (data.details === D.LEVEL_PARSING_ERROR || data.details === D.LEVEL_EMPTY_ERROR) {
        this.handleLiveFailure('ended', data.details, status)
        return
      }
      if (!data.fatal) return
      if (status === 404 || status === 410 || data.details === D.MANIFEST_PARSING_ERROR) {
        this.handleLiveFailure('ended', data.details, status)
      } else {
        this.handleLiveFailure('reconnect', data.details, status)
      }
      return
    }

    if (!data.fatal) return

    // Nothing loaded yet, so we can't tell a VOD that doesn't exist from a
    // live stream that's still starting: retry 404 / 5xx / timeouts /
    // parse failures by re-requesting the manifest (loadSource — startLoad
    // never re-requests a manifest that failed).
    if (!this.readyEmitted && data.type === Hls.ErrorTypes.NETWORK_ERROR && this.hls
      && this.initialRetries < INITIAL_RETRY_MS.length) {
      const delay = INITIAL_RETRY_MS[this.initialRetries] ?? 5000
      this.initialRetries += 1
      const hls = this.hls
      if (this.retryTimer) clearTimeout(this.retryTimer)
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null
        if (this.destroyed || this.hls !== hls) return
        hls.loadSource(this.opts.src)
      }, delay)
      return
    }

    // No quality this browser can decode: restarting media can't change that,
    // and trying left a blank player with no error.
    if (data.details === D.MANIFEST_INCOMPATIBLE_CODECS_ERROR) {
      this.failWith(data, status, denyReason)
      return
    }

    if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
      if (this.mediaRecoveries < 2 && this.hls) {
        this.mediaRecoveries += 1
        try { this.hls.recoverMediaError(); return } catch { /* fall through */ }
      }
      this.failWith(data, status, denyReason)
      return
    }

    if (data.type === Hls.ErrorTypes.NETWORK_ERROR && status !== 404 && status !== 410
      && this.networkRetries < MANIFEST_RETRY_MS.length && this.hls) {
      const delay = MANIFEST_RETRY_MS[this.networkRetries] ?? 4000
      this.networkRetries += 1
      const hls = this.hls
      const manifest = data.details === D.MANIFEST_LOAD_ERROR || data.details === D.MANIFEST_LOAD_TIMEOUT
      if (this.retryTimer) clearTimeout(this.retryTimer)
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null
        if (this.destroyed || this.hls !== hls) return
        // startLoad() never re-requests a manifest that failed to load.
        if (manifest) hls.loadSource(this.opts.src)
        else hls.startLoad()
      }, delay)
      return
    }

    this.failWith(data, status, denyReason)
  }

  private failWith(data: ErrorData, status: number | undefined, denyReason: string | undefined): void {
    const out: ErrorEvent = {
      fatal: true,
      type: data.type,
      details: data.details,
      message: data.error?.message || data.details,
    }
    if (status) out.status = status
    const url = readErrorUrl(data)
    if (url) out.url = url
    const reason = denyReason || ((status === 401 || status === 403) ? this.lastDenyReason : undefined)
    if (reason) out.denyReason = reason
    this.recovering = false
    this.clearRecoveryTimers()
    this.stopSession()
    this.emit('error', out)
  }

  /** Stop the current hls.js session without destroying it inside its own
   *  event dispatch (hls.js keeps running code after triggering ERROR). */
  private stopSession(): void {
    this.stopLiveEdgeMonitor()
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null }
    const old = this.hls
    if (!old) return
    this.hls = null
    try { old.stopLoad() } catch { /* ignore */ }
    setTimeout(() => { try { old.destroy() } catch { /* ignore */ } }, 0)
  }

  /** A live session failed. `ended`: the stream is gone (emit `streamended`
   *  once). `reconnect`: transient-looking failure. Either way, reopen the
   *  same source after a back-off: the edge serves the stream's recording
   *  on the live URLs shortly after it stops, so this lands on the VOD. */
  private handleLiveFailure(kind: 'ended' | 'reconnect', reason: string, status?: number): void {
    if (this.destroyed || this.recoveryTimer) return
    if (this.stableTimer) { clearTimeout(this.stableTimer); this.stableTimer = null }
    if (status) this.lastRecoveryStatus = status
    // Closing the session resets the element to paused, so remember now that
    // the viewer was watching; `||`: later attempts find it paused already.
    this.resumeAfterRecovery = this.resumeAfterRecovery || !this.video.paused
    const wasLive = this.isLive
    this.isLive = false
    this.liveDetails = null
    this.stopSession()
    if (kind === 'ended' && !this.endedEmitted) {
      this.endedEmitted = true
      this.emit('streamended', { reason })
    } else if (wasLive) {
      this.emit('livesync', { atEdge: false, latency: NaN })
    }
    if (this.recoveryAttempts >= STREAM_END_RETRY_MS.length) {
      this.recovering = false
      const out: ErrorEvent = {
        fatal: true,
        type: Hls.ErrorTypes.NETWORK_ERROR,
        details: this.endedEmitted ? 'streamEnded' : 'liveReconnectFailed',
        message: this.endedEmitted
          ? 'The live stream ended and no recording is available'
          : 'Lost the live stream and could not reconnect',
      }
      if (this.lastRecoveryStatus) out.status = this.lastRecoveryStatus
      this.emit('error', out)
      return
    }
    const delay = STREAM_END_RETRY_MS[this.recoveryAttempts] ?? 12000
    this.recoveryAttempts += 1
    this.recovering = true
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null
      if (this.destroyed) return
      // Reopen the original source (leave the delayed dub master if the
      // viewer was on it: the recording lives at the original URL).
      const src = this.liveSrc || this.opts.src
      this.opts = { ...this.opts, src }
      this.dubMode = false
      this.dubOffer = null
      this.liveSrc = null
      this.pendingDubLang = null
      this.startHls(src, this.opts.withCredentials !== false)
      if (this.resumeAfterRecovery) {
        this.followingLive = true
        // Pends until there is something to play; rejected if this attempt
        // fails too, and the next one asks again.
        this.video.play().catch(() => {})
      }
    }, delay)
  }

  private clearRecoveryTimers(): void {
    if (this.recoveryTimer) { clearTimeout(this.recoveryTimer); this.recoveryTimer = null }
    if (this.stableTimer) { clearTimeout(this.stableTimer); this.stableTimer = null }
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null }
  }

  // ── emit ──────────────────────────────────────────────────────

  private emit<K extends PlayerEventName>(event: K, data: PlayerEventMap[K]): void {
    if (this.destroyed) return
    const bucket = this.listeners[event] as Set<PlayerEventListener<K>> | undefined
    if (!bucket || bucket.size === 0) return
    // Snapshot before iterating — listeners may unsubscribe themselves.
    for (const fn of Array.from(bucket)) {
      try { fn(data) } catch (e) {
        // Don't let one bad listener kill the rest. Surface via console
        // so customer apps can debug their own handlers.
        console.error('[hakari/player] listener threw', e)
      }
    }
  }
}

// ── helpers ─────────────────────────────────────────────────────

interface HlsRuntimeLevel {
  height: number
  width: number
  bitrate: number
}

function toPublicLevels(hlsLevels: readonly HlsRuntimeLevel[]): PlayerLevel[] {
  return hlsLevels.map((l, i) => ({
    height: l.height,
    width: l.width,
    bitrate: l.bitrate,
    index: i,
  }))
}

/** Pull the three CloudFront-style auth params (Policy, Signature,
 *  Key-Pair-Id) from a URL and return them re-encoded as a query
 *  fragment ready to append to a sibling URL. Returns null when any
 *  of the three are absent. Used to ferry auth from the playback URL
 *  onto the thumbnail VTT URL so the <track> fetch carries auth
 *  before the edge cookies have landed. */
/**
 * hls.js request hook for signed playback.
 *
 * Variant playlists and segments are referenced by relative URLs, and URL
 * resolution drops the master's query string, so a signed `src` only signs
 * the master. The edge also sets a `Hakari-Auth` cookie on that first hit,
 * but browsers drop it often enough (privacy settings, extensions, partitioned
 * storage) that playback cannot depend on it. When `src` carries the
 * CloudFront-style triple, the same triple is appended to every request to
 * the same host: the policy's Resource covers the whole stream or VOD path,
 * so this is exactly how signed URLs are meant to be reused.
 */
export function signedXhrSetup(src: string, withCredentials: boolean) {
  const auth = extractCfAuthFromUrl(src)
  let host = ''
  try { host = new URL(src).host } catch { /* relative src: same host */ }
  return (xhr: XMLHttpRequest, url: string) => {
    let target = url
    if (auth && !/[?&]Policy=/.test(url)) {
      let sameHost = true
      try { sameHost = !host || new URL(url, src).host === host } catch { /* keep */ }
      if (sameHost) target = url + (url.includes('?') ? '&' : '?') + auth
    }
    if (target !== url) xhr.open('GET', target, true)
    if (withCredentials) xhr.withCredentials = true
  }
}

function extractCfAuthFromUrl(url: string): string | null {
  const q = url.indexOf('?')
  if (q < 0) return null
  const have: Record<string, string> = {}
  for (const kv of url.substring(q + 1).split('&')) {
    const eq = kv.indexOf('=')
    if (eq < 0) continue
    const name = kv.substring(0, eq)
    if (name === 'Policy' || name === 'Signature' || name === 'Key-Pair-Id') {
      have[name] = kv.substring(eq + 1)  // already encoded; pass through
    }
  }
  if (!have.Policy || !have.Signature || !have['Key-Pair-Id']) return null
  return `Policy=${have.Policy}&Signature=${have.Signature}&Key-Pair-Id=${have['Key-Pair-Id']}`
}

/** Pull HTTP status code off an hls.js error payload. Different error
 *  shapes attach the response differently — manifest loads use
 *  `data.response.code`, fragment loads sometimes use the same, and
 *  network details might also expose the underlying XHR's status. */
function readResponseCode(data: ErrorData): number | undefined {
  const r = (data as { response?: { code?: number } }).response
  if (r && typeof r.code === 'number') return r.code
  const xhr = (data as { networkDetails?: XMLHttpRequest | unknown }).networkDetails
  if (xhr && typeof (xhr as XMLHttpRequest).status === 'number') {
    const s = (xhr as XMLHttpRequest).status
    return s > 0 ? s : undefined
  }
  return undefined
}

/** Best-effort: pull `X-Deny-Reason` off the failing response if hls.js
 *  surfaced it. Different error shapes hold the response in different
 *  places (manifest vs fragment loads). Return undefined if not found. */
function readDenyReason(data: ErrorData): string | undefined {
  // Fragment / playlist loaders attach the underlying XHR via networkDetails.
  const xhr = (data as { networkDetails?: XMLHttpRequest | unknown }).networkDetails
  if (xhr && typeof (xhr as XMLHttpRequest).getAllResponseHeaders === 'function') {
    // getAllResponseHeaders lists only CORS-exposed headers; asking for an
    // unexposed one with getResponseHeader logs a console error.
    const all = (xhr as XMLHttpRequest).getAllResponseHeaders() || ''
    const m = /^x-deny-reason:\s*(.+?)\s*$/im.exec(all)
    if (m && m[1]) return m[1]
  }
  // Some hls.js versions stash response headers on `data.response`.
  const response = (data as { response?: { headers?: Record<string, string> } }).response
  const v = response?.headers?.['x-deny-reason'] || response?.headers?.['X-Deny-Reason']
  return v || undefined
}

function isPlaylistError(details: string): boolean {
  return details === Hls.ErrorDetails.MANIFEST_LOAD_ERROR
    || details === Hls.ErrorDetails.LEVEL_LOAD_ERROR
    || details === Hls.ErrorDetails.AUDIO_TRACK_LOAD_ERROR
    || details === Hls.ErrorDetails.SUBTITLE_LOAD_ERROR
}

/** URL of the request that failed, without its query string (which may carry a signature). */
function readErrorUrl(data: ErrorData): string | undefined {
  const d = data as { url?: string; response?: { url?: string }; frag?: { url?: string }; context?: { url?: string } }
  const u = d.response?.url || d.url || d.context?.url || d.frag?.url
  return u ? u.replace(/[?#].*$/, '') : undefined
}
