/** ClearKey decryption for Hakari's DRM-protected streams.
 *
 *  The content is standard CMAF `cbcs`. The key is fetched from the licence URL
 *  up front and given to the browser's ClearKey CDM before any media loads,
 *  so it does not depend on which DRM systems the playlist advertises. */

export interface HakariDrmOptions {
  /** ClearKey licence URL with its ticket: `licenseUrls.clearkey` from the
   *  playback-ticket response, plus `?token=<ticket>`. */
  clearkey: string
}

export class DrmError extends Error {
  constructor(readonly details: string, message: string, readonly status?: number) {
    super(message)
  }
}

const CLEARKEY = 'org.w3.clearkey'
const FETCH_TRIES = 3
const UNSUPPORTED = 'This browser cannot play this protected video. Try Chrome or Edge on a computer or Android'

/** Video types a stream may use; the browser picks what it can decrypt. */
const VIDEO_TYPES = [
  'video/mp4; codecs="avc1.640028"',
  'video/mp4; codecs="avc1.42E01E"',
  'video/mp4; codecs="hvc1.1.6.L120.90"',
]

async function fetchLicence(url: string): Promise<Uint8Array> {
  for (let i = 1; ; i++) {
    const res = await fetch(url, { cache: 'no-store' }).catch(() => null)
    if (res?.ok) return new Uint8Array(await res.arrayBuffer())
    // A refused ticket stays refused; anything else may pass.
    if (i >= FETCH_TRIES || (res && res.status >= 400 && res.status < 500)) {
      throw new DrmError(
        'keySystemLicenseRequestFailed',
        res ? `The licence server answered ${res.status}` : 'The licence server could not be reached',
        res?.status,
      )
    }
    await new Promise((r) => setTimeout(r, 500 * i))
  }
}

/** One MediaKeys per element, for as long as it lives. An element takes one at
 *  a time and refuses a second call while the first is running, which is what
 *  two players in quick succession on it did (React mounts twice in dev). */
const keysByVideo = new WeakMap<HTMLVideoElement, Promise<MediaKeys>>()

/** Prepare `video` for protected media. Resolves to a cleanup function. */
export async function setupClearKey(video: HTMLVideoElement, licenceUrl: string): Promise<() => void> {
  if (!navigator.requestMediaKeySystemAccess) {
    throw new DrmError('keySystemNoAccess', 'This browser cannot play protected video here (it needs an https page)')
  }
  // Safari says yes to ClearKey but cannot decrypt cbcs with it, and does not
  // report which schemes it knows, so the first segment failed cryptically.
  if (/^Apple/.test(navigator.vendor || '')) throw new DrmError('keySystemNoAccess', UNSUPPORTED)
  const licence = await fetchLicence(licenceUrl)
  let kids: string[] = []
  try {
    kids = (JSON.parse(new TextDecoder().decode(licence)).keys as Array<{ kid: string }>).map((k) => k.kid)
  } catch { /* handled below */ }
  if (!kids.length) throw new DrmError('keySystemNoKeys', 'The licence server sent no key')

  // Asking for cbcs by name: a browser that knows it cannot do it refuses here,
  // not on the first segment.
  const config = (encryptionScheme: string): MediaKeySystemConfiguration => ({
    initDataTypes: ['keyids', 'cenc'],
    videoCapabilities: VIDEO_TYPES.map((contentType) => ({ contentType, encryptionScheme })),
    audioCapabilities: [{ contentType: 'audio/mp4; codecs="mp4a.40.2"', encryptionScheme }],
  })
  let keys: MediaKeys
  try {
    let shared = keysByVideo.get(video)
    if (!shared) {
      shared = (async () => {
        const access = await navigator.requestMediaKeySystemAccess(CLEARKEY, [config('cbcs')])
        const k = await access.createMediaKeys()
        await video.setMediaKeys(k)
        return k
      })()
      keysByVideo.set(video, shared)
      shared.catch(() => keysByVideo.delete(video))
    }
    keys = await shared
  } catch (e) {
    throw new DrmError('keySystemNoAccess', `${UNSUPPORTED} (${(e as Error).message})`)
  }
  const session = keys.createSession('temporary')
  const close = () => { session.close().catch(() => { /* already closed */ }) }
  try {
    await session.generateRequest('keyids', new TextEncoder().encode(JSON.stringify({ kids })))
    await session.update(licence as BufferSource)
  } catch (e) {
    close()
    throw new DrmError('keySystemSessionUpdateFailed', `The key was not accepted: ${(e as Error).message}`)
  }
  return close
}
