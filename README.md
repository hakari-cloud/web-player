# @hakari/web-player

Embed-friendly HLS / LL-HLS player for [Hakari](https://hakari.cloud) live streams and VODs.

Wraps `hls.js` with sensible defaults for Hakari's signed-playback flow:
- `withCredentials: true` by default so the `Hakari-Auth` cookie (set by the edge on the first signed request) carries across child requests.
- LL-HLS on by default (`#EXT-X-PART` + blocking reload). Auto-falls-back to classic HLS for static VOD playlists.
- Native HLS path on Safari / iOS uses `crossOrigin="use-credentials"` so the cookie attaches there too.
- Errors carry the HTTP `status` and the edge's `X-Deny-Reason` (`denyReason`) so you can show a useful message ("session expired", "wrong stream", …). A 401/403 fails at once instead of retrying.
- Live streams are detected from the media playlist: `ready.live`, `player.live`, `liveLatency` and `atLiveEdge` reflect it.
- When a live stream ends, the player emits `streamended` and reopens the same URL, where the edge serves the stream's recording.

> **Event emission is local only.** The player fires events to listeners you register via `.on()`. Nothing is sent to a server. Telemetry / analytics is a future addition behind an explicit opt-in.

## Install

```sh
npm i @hakari/web-player
```


## DRM (ClearKey)

For a DRM-protected stream, pass the licence URL from the playback-ticket response with its ticket:

```js
const t = await (await fetch('/my-backend/playback-ticket')).json()

new HakariPlayer(video, {
  src: t.playbackUrls.llhls,
  drm: { clearkey: `${t.licenseUrls.clearkey}?token=${encodeURIComponent(t.ticket)}` },
})
```

The player fetches the key before playback starts. The page must be on `https` (or `localhost`). A refused
licence is a fatal `error` event of type `keySystemError`. Safari does not support ClearKey, so the player
reports an error there instead of playing.

## Usage

```ts
import { HakariPlayer } from '@hakari/web-player'

const video = document.getElementById('player') as HTMLVideoElement
const player = new HakariPlayer(video, {
  // Signed playback URL. Mint it server-side via
  // POST /v1/projects/<slug>/streams/<id>/playback-ticket
  src: 'https://stream.hakari.cloud/s/<token>/<orgSlug>/<streamKey>/llhls.m3u8',
})

player.on('ready', (e) => {
  console.log('live?', e.live, 'duration', e.duration, 'levels', e.levels)
})
player.on('streamended', () => showBanner('The stream has ended. Loading the recording…'))
player.on('error', (e) => {
  if (e.status === 401 && e.denyReason === 'sig:expired') refreshTokenAndReload()
  else console.error(e.status, e.denyReason, e.message)
})

player.play()
```

## Embed (no bundler, no importmap)

Drop a single script tag - `hls.js` is inlined, `HakariPlayer` is exposed
on `window`. ~160 KB gzipped.

```html
<video id="v" controls playsinline></video>
<script src="https://unpkg.com/@hakari/web-player/dist/web-player.standalone.global.js"></script>
<script>
  new HakariPlayer(document.getElementById('v'), {
    src: 'https://stream.hakari.cloud/s/<token>/<orgSlug>/<streamKey>/llhls.m3u8',
    autoplay: true,
    muted: true,
  })
</script>
```

## Options

| Option | Type | Default | Notes |
|---|---|---|---|
| `src` | `string` | required | Playback URL. For signed playback, use the `playbackUrl` from `POST …/playback-ticket` (token in the path, so every player carries it to child requests). The player doesn't fetch tickets. |
| `autoplay` | `boolean` | `false` | Pair with `muted: true` - browsers block autoplay with audio. |
| `muted` | `boolean` | `false` | |
| `lowLatency` | `boolean` | `true` | LL-HLS partial-segment playback. Safe for VOD too. |
| `withCredentials` | `boolean` | `true` | Send cookies on every media request. Required for signed-playback. |
| `debug` | `boolean` | `false` | Verbose hls.js logging to console. |
| `liveLatency` | `{ target: number; max: number }` | LL-HLS `{ target: 4, max: 6 }`, classic HLS `{ target: 15, max: 20 }` | Seconds behind the live edge. `target` is where hls.js aims to play (hls.js `liveSyncDuration`, it speeds up slightly to hold it); past `max` (hls.js `liveMaxLatencyDuration`) it jumps forward, and `atLiveEdge` / `livesync` report "behind". `liveSyncDuration` / `liveMaxLatencyDuration` set in `hlsConfig` take precedence. |
| `thumbnailVtt` | `string` | - | Sprite-thumbnail WebVTT for scrub previews (`getThumbnailAt(time)`). |
| `overrideNative` | `boolean` | `true` | Use hls.js even where the browser has native HLS. `false` uses Safari's native HLS (no quality menu, no `streamended` recovery). |
| `hlsConfig` | `Partial<HlsConfig>` | `{}` | Escape hatch - merged on top of player defaults. |

## Events

```ts
player.on(event, handler) // returns an unsubscribe function
player.off(event, handler)
```

| Event | Payload | When |
|---|---|---|
| `ready` | `{ duration, live, levels }` | The first media playlist loaded, so liveness is known. `live` is `true` for a live stream; `duration` is the VOD length in seconds (`null` when live). Fires once per playback session: again after `streamended` when the recording loads, and when switching to the delayed dub master. (Before 0.4.1 it fired on master-playlist parse and always said `live: false` for a multivariant URL.) |
| `playing` | - | Playback running. |
| `pause` | - | Playback paused. |
| `ended` | - | Reached end of media (VOD). |
| `levelparsed` | `{ levels }` | Variant ladder parsed. |
| `qualitychange` | `{ height, bitrate, auto }` | ABR switched, or `setQuality` applied. |
| `livesync` | `{ atEdge, latency }` | Live only: the viewer moved behind the live edge (`atEdge: false`) or caught up. `latency` in seconds. |
| `audiotracks` | `{ tracks, current }` | Audio renditions (original + dubbed languages) changed. |
| `subtitletracks` | `{ tracks, current }` | Subtitle renditions changed. |
| `streamended` | `{ reason }` | A live stream this player was playing ended (its playlists began to 404, or the URL started serving the finished recording). The player reopens the same URL after ~3 s, then 4, 6, 8, 12 s (5 tries) until the edge serves the recording, then fires `ready` with `live: false`. The recording loads at 0:00 and plays only if the `<video>` autoplays (`autoplay` option / `autoPlay` prop); otherwise it waits for play. No recording after the last try → `error` with `details: 'streamEnded'`. Never fires for a session that started on a VOD. |
| `error` | `ErrorEvent` (below) | Something playback can't recover from. Non-fatal hls.js errors are retried internally and don't fire. |

### Error payload

```ts
interface ErrorEvent {
  fatal: true
  type: string        // hls.js error type: 'networkError' | 'mediaError' | 'otherError' | …
  details: string     // hls.js details ('manifestLoadError', 'levelLoadError', …) or 'streamEnded'
  message: string
  status?: number     // HTTP status of the failing request: 401, 403, 404, …
  url?: string        // failing request URL, query string removed
  denyReason?: string // edge X-Deny-Reason: 'sig:missing-auth', 'sig:expired', …
}
```

- **401 / 403** (missing, invalid or expired signed-playback token) fire `error` right away; the player doesn't retry them. `denyReason` comes from the edge's `X-Deny-Reason` response header.
- **Before the first media playlist loads** (liveness still unknown), 404, 5xx, timeouts and parse failures re-request the manifest after 1, 2, 3, 4, 5 s (about 15 s in all) before `error`: a live URL can 404 for a few seconds right after go-live while the first segments are produced.
- **Once a VOD playlist has loaded**, a 404 fires `error` right away; other network failures (5xx, timeouts) are retried up to 3 times (1 s, 2 s, 4 s) before `error`. On a live stream, failures follow the `streamended` back-off instead.
- Media (decode) errors are recovered twice before `error`.
- After a fatal `error` the player stops loading; create a new player (or change `src`) to try again.

## API

```ts
player.play(): Promise<void>
player.pause(): void
player.setQuality(height: number | 'auto'): void
player.levels: PlayerLevel[]   // current variants
player.autoQuality: boolean
player.live: boolean            // true once a live media playlist loaded
player.liveLatency: number      // seconds behind the live edge (NaN when not live)
player.atLiveEdge: boolean      // within liveLatency.max of the edge
player.goLive(): void           // jump to the live edge
player.destroy(): void          // tear down hls.js, drop listeners
```

## React

The React subexport ships **two** components and one helper:

| Import | Renders | When to use |
|---|---|---|
| `<HakariPlayer>` | Custom controls UI (play/pause, seekbar with scrub thumbnails, time, mute, quality menu, fullscreen, live indicator) | The default. Drop in and you get a full player. |
| `<HakariVideo>` | Bare `<video>` with native browser controls | When you want to build your own UI from scratch. |
| `<ScrubThumbnail>` | A single sprite tile cropped + positioned | Building a custom seekbar with `<HakariVideo>` and want our thumbnail rendering. |

```tsx
import { HakariPlayer, type HakariPlayerHandle } from '@hakari/web-player/react'

function StreamPage({ signedUrl, thumbnailsVtt }) {
  const ref = useRef<HakariPlayerHandle>(null)

  return (
    <HakariPlayer
      ref={ref}
      src={signedUrl}
      thumbnailVtt={thumbnailsVtt}
      autoPlay
      muted
      accentColor="#3BFFD4"
      onReady={(e) => console.log('live?', e.live)}
      onStreamEnded={() => console.log('stream ended, loading the recording')}
      onError={(e) => alert(e.status === 401 ? 'Playback link expired' : e.message)}
    />
  )
}
```

Imperative API on the ref:

```ts
ref.current?.play()
ref.current?.pause()
ref.current?.setQuality(720)        // or 'auto'
ref.current?.toggleFullscreen()
ref.current?.video()                 // raw HTMLVideoElement
ref.current?.player()                // raw HakariPlayer (vanilla)
```

### Theming

```tsx
<HakariPlayer
  src={signedUrl}
  theme={{
    accent: '#ff3a8c',          // seekbar fill, scrub handle, active menu
    text: '#fff',
    live: '#ff3b3b',
    overlay: 'rgba(0,0,0,0.85)', // controls bar gradient peak
    menuBg: 'rgba(20,20,28,0.95)',
    menuBorder: 'rgba(255,255,255,0.08)',
    hover: 'rgba(255,255,255,0.15)',
  }}
/>
```

Each slot maps to a CSS variable on the player root (`--hakari-accent`,
`--hakari-text`, `--hakari-live`, `--hakari-overlay`, `--hakari-menu-bg`,
`--hakari-menu-border`, `--hakari-hover`). Pass any subset; unset slots
fall back to the built-in dark defaults. For repo-wide theming, write
to those variables from your own CSS targeting `.hakari-player` instead
of passing the prop on every instance.

`accentColor="#ff3a8c"` is kept as a shorthand for `theme={{ accent: ... }}`.

### Hiding individual controls

```tsx
<HakariPlayer
  src={signedUrl}
  controls={{ quality: false, fullscreen: false }}  // hide just these two
/>
<HakariPlayer src={signedUrl} controls={false} />   // hide all controls
```

**Plain JS / no React?** Just install the package - `import { HakariPlayer } from '@hakari/web-player'` works on its own. The bundle your visitors download stays React-free.

**Using React?** Install `react` and `react-dom` in your app alongside `@hakari/web-player`. We don't bundle our own copy - we use whichever version your app already has, so you never end up with two Reacts in the same page.

## Education mode (live chat and polls)

`HakariClassroom` is the player with live chat and polls beside it. It takes every `HakariPlayer` prop plus `room`.

```tsx
import { HakariClassroom } from '@hakari/web-player/react'

<HakariClassroom
  src={playbackUrl}
  room={{
    url: 'wss://YOUR_CLASS_SERVER/v1/ws',
    getToken: async () => (await (await fetch('/my-backend/class-token')).json()).token,
  }}
/>
```

Without React:

```html
<div id="class"></div>
<script src="https://unpkg.com/@hakari/web-player@0.6.0/dist/classroom.standalone.global.js"></script>
<script>
  const leave = HakariClassroom.mount(document.getElementById('class'), {
    src: playbackUrl,
    room: { url: 'wss://YOUR_CLASS_SERVER/v1/ws', getToken: () => fetchTokenFromYourBackend() },
  })
</script>
```

- **Polls:** one correct answer, several correct answers, a number, or a vote. Students see a poll when their own video reaches the moment it was sent, so nobody sees it before the teacher says it. In fullscreen, polls appear over the video.
- **Chat:** open to everyone, questions to the teacher only, or off, with slow mode. Teachers and moderators can delete messages and mute students.
- **Roles:** the token decides whether someone is a `student`, `moderator` or `teacher`. Sign it on your backend, never in the page.

Class token (RS256 JWT, signed with your Hakari project signing key):

```js
jwt.sign({ sub: user.id, name: user.name, room: 'physics-101', role: 'student' }, privateKeyPem, {
  algorithm: 'RS256', keyid: SIGNING_KEY_ID, expiresIn: '4h',
})
```

`getToken` runs again on every reconnect, so return a fresh token. To build your own interface, use `HakariRoom` from
`@hakari/web-player`, with `videoTime: () => player.wallClock`.

## Browser support

- Chrome / Edge / Firefox: hls.js (MSE).
- Safari (macOS / iOS): native HLS via `<video src=…>`.

## Development

```sh
git clone git@github.com:hakari-cloud/web-player.git
cd web-player
npm install
npm run example   # vite dev server with examples/index.html
npm run build     # produces dist/{esm,cjs,d.ts}
```

## License

MIT
