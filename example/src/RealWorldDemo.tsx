import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Hls from 'hls.js'
import NetPlayer, { Overlay } from '../../src'

// ---------------------------------------------------------------------------
// This file is a faithful, self-contained port of how projectExample.jsx drives
// NetPlayer in production. It keeps the SAME structure and ordering that the
// real page relies on, so bugs reproduce here exactly as they do on the site:
//
//  - a title (movieDetails) with seasons / episodes
//  - "servers" (filteredEnabledServers) that each return their own sources for
//    the SAME episode
//  - changing `selectedServer` / `episode` does NOT set `sources` in the same
//    commit: a separate effect "fetches" and calls setEmbedUrls(...) afterwards.
//    This two-phase update is what makes the reset effect clean up the OLD
//    player before the new one initialises.
//  - the resume bookkeeping: `initialTimeSetRef` reset on [selectedServer, episode],
//    `fetchInitialTime` reading `savedHistoryDataV1_<title>_<releaseDate>`
//  - the hls.js quality logic (hlsConfig thresholds + FRAG_LOADED / periodic
//    forcing) and the dash.js quality logic
//  - `useAutoSource={true}` with hlsConfig / dashConfig / i18n / skipsegments /
//    components.Overlay / onInit / onHlsInit / onDashInit — same props as prod.
//
// Firestore, PostHog and staff-only logging are intentionally dropped (not
// available here); everything else mirrors production.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Title metadata (mirrors movieDetails)
// ---------------------------------------------------------------------------
const movieDetails = {
  id: 4517,
  type: 'TV Series' as 'TV Series' | 'Movie',
  title: 'Demo.Show.S01',
  releaseDate: '2010-09-27',
  image: 'https://cdn.bitmovin.com/content/assets/sintel/poster.png',
  backdropImage: 'https://cdn.bitmovin.com/content/assets/sintel/background.jpg',
  description: 'Demo title used to exercise the NetPlayer flows.',
  rating: 8.1,
  genres_ids: [16, 14],
  originalType: 'tv',
}

interface SourceItem {
  file: string
  label: string
  type?: string
}

interface EpisodeDef {
  id: string
  season: number
  number: number
  title: string
  hlsMaster: string
  dash: string
  mp4: string
  renditions: SourceItem[]
}

// ---------------------------------------------------------------------------
// Episodes (mirrors seasonData[season])
// ---------------------------------------------------------------------------
const EPISODES: EpisodeDef[] = [
  {
    id: 's1e1',
    season: 1,
    number: 1,
    title: 'Sintel',
    hlsMaster: 'https://cdn.bitmovin.com/content/assets/sintel/hls/playlist.m3u8',
    dash: 'https://cdn.bitmovin.com/content/assets/sintel/sintel.mpd',
    mp4: 'https://www.dragon1.com/video/mp4/BigBuck_Bunny_1280x720_30mb.mp4',
    renditions: [
      { file: 'https://cdn.bitmovin.com/content/assets/sintel/hls/video/10000kbit.m3u8', label: '1920' },
      { file: 'https://cdn.bitmovin.com/content/assets/sintel/hls/video/6000kbit.m3u8', label: '1080' },
      { file: 'https://cdn.bitmovin.com/content/assets/sintel/hls/video/4000kbit.m3u8', label: '720' },
      { file: 'https://cdn.bitmovin.com/content/assets/sintel/hls/video/1100kbit.m3u8', label: '480' },
      { file: 'https://cdn.bitmovin.com/content/assets/sintel/hls/video/800kbit.m3u8', label: '360' },
    ],
  },
  {
    id: 's1e2',
    season: 1,
    number: 2,
    title: 'Big Buck Bunny',
    hlsMaster: 'https://cdn.bitmovin.com/content/assets/bbb/stream.m3u8',
    dash: 'https://cdn.bitmovin.com/content/assets/bbb/stream.mpd',
    mp4: 'https://www.dragon1.com/video/mp4/BigBuck_Bunny_1280x720_30mb.mp4',
    renditions: [],
  },
  {
    id: 's1e3',
    season: 1,
    number: 3,
    title: 'Art of Motion',
    hlsMaster:
      'https://cdn.bitmovin.com/content/assets/art-of-motion-dash-hls-progressive/m3u8s/f08e80da-bf1d-4e3d-8899-f0f6155f6efa.m3u8',
    dash: 'https://cdn.bitmovin.com/content/assets/art-of-motion-dash-hls-progressive/mpds/f08e80da-bf1d-4e3d-8899-f0f6155f6efa.mpd',
    mp4: 'https://www.dragon1.com/video/mp4/BigBuck_Bunny_1280x720_30mb.mp4',
    renditions: [],
  },
]

const seasonData: Record<number, EpisodeDef[]> = { 1: EPISODES }

// ---------------------------------------------------------------------------
// Servers (mirrors filteredEnabledServers) — each server returns its own source
// shape for the same episode, like the different provider branches in prod.
// ---------------------------------------------------------------------------
type ServerKind = 'hls-single' | 'hls-multi' | 'dash' | 'mp4' | 'broken'

interface ServerDef {
  serverNumber: number
  serverName: string
  description: string
  kind: ServerKind
  build: (episode: EpisodeDef) => SourceItem[]
}

const SERVERS: ServerDef[] = [
  {
    serverNumber: 1,
    serverName: 'vidsrc',
    description: 'HLS · single "auto" master playlist (setEmbedUrls([{ file, label: "auto" }]))',
    kind: 'hls-single',
    build: (episode) => [{ file: episode.hlsMaster, label: 'auto' }],
  },
  {
    serverNumber: 2,
    serverName: 'proxy',
    description: 'HLS · multi list from fetchM3U8 (auto + explicit renditions)',
    kind: 'hls-multi',
    build: (episode) =>
      episode.renditions.length
        ? [{ file: episode.hlsMaster, label: 'auto' }, ...episode.renditions]
        : [{ file: episode.hlsMaster, label: 'auto' }],
  },
  {
    serverNumber: 3,
    serverName: 'dash',
    description: 'DASH · proxied manifest ([{ file, label: "auto", type: "dash" }])',
    kind: 'dash',
    build: (episode) => [{ file: episode.dash, label: 'auto', type: 'dash' }],
  },
  {
    serverNumber: 4,
    serverName: 'mp4',
    description: 'MP4 · direct file ([{ file, label: "auto", type: "mp4" }])',
    kind: 'mp4',
    build: (episode) => [{ file: episode.mp4, label: 'auto', type: 'mp4' }],
  },
  {
    serverNumber: 5,
    serverName: 'broken',
    description: 'Invalid manifest — exercises the 15s "did not start" auto server switch',
    kind: 'broken',
    build: () => [{ file: 'https://invalid.example.com/nope/playlist.m3u8', label: 'auto' }],
  },
]

const DEFAULT_SERVER = SERVERS[0].serverNumber

// ---------------------------------------------------------------------------
// Subtitles
// ---------------------------------------------------------------------------
const subtitlesArray = [
  {
    lang: '(PT v2) Demo',
    language: '(PT v2) Demo',
    file: 'https://gist.githubusercontent.com/streamamos/239d3cb55bf6b3535dd11fba14b26178/raw/noSource.srt',
  },
]

// ---------------------------------------------------------------------------
// Skip segments
// ---------------------------------------------------------------------------
const skipSegments = {
  intro: { start_ms: null as number | null, end_ms: 10000, confidence: 0.25, submission_count: 1 },
  recap: { start_ms: null as number | null, end_ms: null as number | null, confidence: 0.25, submission_count: 1 },
  credits: { start_ms: 100000, end_ms: null as number | null, confidence: 0.25, submission_count: 1 },
}

// ---------------------------------------------------------------------------
// i18n (copied from projectExample)
// ---------------------------------------------------------------------------
// Copied from projectExample. It is a PARTIAL override — the player merges it
// over its defaults (mergeDeep), exactly like production does.
const portugueseI18n: any = {
  controls: {
    play: 'Reproduzir ({{shortcut}})',
    pause: 'Pausar ({{shortcut}})',
    forward: 'Avançar {{time}} Segundos',
    backward: 'Retroceder {{time}} Segundos',
    enableSubtitle: 'Ativar Legendas',
    disableSubtitle: 'Desativar Legendas',
    settings: 'Definições',
    enterFullscreen: 'Ativar Ecrã Inteiro ({{shortcut}})',
    exitFullscreen: 'Desativar Ecrã Inteiro ({{shortcut}})',
    muteVolume: 'Desativar Som ({{shortcut}})',
    unmuteVolume: 'Ativar Som ({{shortcut}})',
    sliderDragMessage: 'Arrasta para Procurar',
    screenshot: 'Captura de Ecrã',
  },
  settings: {
    audio: 'Áudio',
    playbackSpeed: 'Velocidade de Reprodução',
    quality: 'Qualidade',
    subtitle: 'Legenda',
    subtitleSettings: 'Personalização',
    reset: 'Repor',
    none: 'Nenhum',
    off: 'Desligada',
    onBlur: 'Ativado',
    offBlur: 'Desativado',
    subtitleBackgroundOpacity: 'Opacidade do Fundo',
    subtitleBackgroundBlur: 'Desfoque do Fundo',
    subtitleFontOpacity: 'Opacidade da Fonte',
    subtitleFontSize: 'Tamanho da Fonte',
    subtitleTextStyle: 'Estilo do Texto',
    subtitleSync: 'Sincronizar',
    subtitleSyncNoDelay: 'Legenda sem Delay',
    subtitleSyncHeading: 'Delay da Legenda',
    subtitleTextColor: 'Cor do Texto',
    apply: 'Repor 0ms',
    cancel: 'Cancelar',
    tooEarly: 'Legendas aparecem {{miliseconds}}ms mais tarde',
    tooLate: 'Legendas aparecem {{miliseconds}}ms mais cedo',
    uploadSubtitle: 'Carregar Legenda',
    mySubtitle: 'A Minha Legenda',
    recommended: 'Recomendado',
    hideTranscript: 'Ocultar Transcrição',
    showTranscript: 'Dificuldade em sincronizar? Mostrar Transcrição',
    transcriptTip:
      'Dica: Pausa o vídeo no início da fala da personagem e clica na legenda específica para uma melhor sincronização',
    subtitleInfo: 'Podes sincronizar ou customizar a legenda na aba "Personalização"',
    qualityInfo: 'Forçar a seleção de uma qualidade pode afetar as faixas de áudio',
  },
}

// ---------------------------------------------------------------------------
// hls.js config passed to NetPlayer (the `hlsConfig` prop), copied from prod.
// ---------------------------------------------------------------------------
const HLS_CONFIG: any = {
  minAutoBitrate: 0,
  lowLatencyMode: true,
  maxMaxBufferLength: 180,
  maxBufferLength: 180,
  maxBufferSize: 200 * 1024 * 1024,
  nudgeOffset: 1.0,
  nudgeMaxRetry: 5,
  abrBandWidthFactor: 0.99,
  abrBandWidthUpFactor: 0.9,
  ignoreDevicePixelRatio: true,
  fragLoadPolicy: {
    default: {
      maxLoadTimeMs: 10000,
      timeoutRetry: { maxNumRetry: 1, retryDelayMs: 0, maxRetryDelayMs: 0 },
    },
  },
}

// dash.js config passed to NetPlayer (the `dashConfig` prop), copied from prod.
const DASH_CONFIG: any = {
  streaming: {
    buffer: {
      stableBufferTime: 20,
      bufferTimeAtTopQuality: 30,
      bufferTimeAtTopQualityLongForm: 60,
      longFormContentDurationThreshold: 600,
      bufferToKeep: 20,
      bufferPruningInterval: 10,
    },
    gaps: { jumpGaps: true, jumpLargeGaps: true, smallGapLimit: 1.5, threshold: 0.3 },
    abr: { usePixelRatioInLimitBitrateByPortal: false },
    retryAttempts: { MediaSegment: 3 },
    retryIntervals: { MediaSegment: 1000 },
  },
}

// dash.js event names (dashjs.MediaPlayer.events.*) — kept as strings so we
// don't depend on the CDN global being ready when this module is evaluated.
const DASH_EVENTS = {
  QUALITY_CHANGE_RENDERED: 'qualityChangeRendered',
  FRAGMENT_LOADING_COMPLETED: 'fragmentLoadingCompleted',
  ERROR: 'error',
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function fmt(t: number | null | undefined) {
  if (t == null || !isFinite(t) || t < 0) return '0:00'
  const m = Math.floor(t / 60)
  const s = Math.floor(t % 60)
  return `${m}:${s.toString().padStart(2, '0')}`
}

const historyStorageKey = (title: string, releaseDate: string) =>
  `savedHistoryDataV1_${title.replace(/[.~*\/\[\]]/g, '')}_${releaseDate}`

function readSavedHistory(title: string, releaseDate: string): any {
  try {
    return JSON.parse(localStorage.getItem(historyStorageKey(title, releaseDate)) || 'null')
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Behavioural config object (mirrors prod's `hlsConfig` constant used by
// handleHlsInit for the bandwidth/quality forcing logic).
// ---------------------------------------------------------------------------
const hlsConfig = {
  goodBandwidthThreshold: 2000,
  bandwidthSafetyFactor: 1,
  consecutiveGoodMeasurements: 3,
  stuckQualityThreshold: 5,
  stuck720Threshold: 20,
  lowQualityThreshold: 360,
  qualityCheckInterval: 5000,
}

// ---------------------------------------------------------------------------
// UI atoms
// ---------------------------------------------------------------------------
const pillStyle = (active: boolean): React.CSSProperties => ({
  padding: '8px 16px',
  borderRadius: 999,
  border: active ? '1px solid #6d5efc' : '1px solid #2b2b30',
  backgroundColor: active ? '#6d5efc' : 'transparent',
  color: active ? '#ffffff' : '#c7c7cf',
  fontSize: 14,
  fontWeight: 500,
  cursor: 'pointer',
  transition: 'all 120ms ease',
})

const Row: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => (
  <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
    <span
      style={{
        fontSize: 12,
        fontWeight: 600,
        letterSpacing: 0.4,
        color: '#9a9aa2',
        textTransform: 'uppercase',
        minWidth: 64,
      }}
    >
      {label}
    </span>
    {children}
  </div>
)

const Toggle: React.FC<{
  checked: boolean
  onChange: (v: boolean) => void
  children: React.ReactNode
  hint?: string
}> = ({ checked, onChange, children, hint }) => (
  <label
    title={hint}
    style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, color: '#c7c7cf', cursor: 'pointer' }}
  >
    <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
    {children}
  </label>
)

const overlayButtonStyle: React.CSSProperties = {
  padding: '10px 18px',
  borderRadius: 8,
  border: 'none',
  backgroundColor: 'rgba(0, 0, 0, 0.72)',
  color: '#fff',
  fontSize: 14,
  fontWeight: 600,
  cursor: 'pointer',
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------
const RealWorldDemo: React.FC = () => {
  const [selectedServer, setSelectedServer] = useState<number>(DEFAULT_SERVER)
  const [episodeId, setEpisodeId] = useState<string>(EPISODES[0].id)

  // `sources` is held in state and only updated by an effect (two-phase), so
  // changing server/episode never re-inits the player in the same commit —
  // exactly like the real fetch flow.
  const [embedUrl, setEmbedUrl] = useState<SourceItem[]>([])
  const [isMP4, setIsMP4] = useState(false)
  const [serverStates, setServerStates] = useState<Record<number, 'working' | 'notWorking'>>({})
  const [isServerLoading, setIsServerLoading] = useState(false)

  const [currentSkipSegment, setCurrentSkipSegment] = useState<{ type: 'intro' | 'recap'; end: number } | null>(null)
  const [isNextEpisodeOverlay, setIsNextEpisodeOverlay] = useState(false)
  const [hasUserDismissedOverlay, setHasUserDismissedOverlay] = useState(false)

  const [playerLog, setPlayerLog] = useState('')
  const [playerLogQuality, setPlayerLogQuality] = useState('')
  const [chunkLoadingInfo, setChunkLoadingInfo] = useState('')
  const [eventLog, setEventLog] = useState<string[]>([])

  // Behaviour switches (production uses the first option; the rest let you
  // compare against what prod does).
  const [autoPlay, setAutoPlay] = useState(true)
  const [withSubtitles, setWithSubtitles] = useState(false)
  const [useAutoSource, setUseAutoSource] = useState(true)
  const [remountPlayer, setRemountPlayer] = useState(false)

  // Refs mirroring prod.
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const hlsRef = useRef<any>(null)
  const dashRef = useRef<any>(null)
  const initialTimeSetRef = useRef(false)
  const cleanupRef = useRef<null | (() => void)>(null)
  const eventListenersRef = useRef<{ event: string; handler: EventListener }[]>([])
  const lastSkipCheckTimeRef = useRef(0)
  const heartbeatRef = useRef<any>(null)
  const lastSavedTimePositionRef = useRef(0)
  const isSavingRef = useRef(false)
  const serverStatesRef = useRef(serverStates)
  serverStatesRef.current = serverStates

  const episode = useMemo(() => EPISODES.find((e) => e.id === episodeId)!, [episodeId])

  const log = useCallback((message: string) => {
    const stamp = new Date().toLocaleTimeString()
    setEventLog((prev) => [`${stamp}  ${message}`, ...prev].slice(0, 40))
  }, [])

  // -------------------------------------------------------------------------
  // Server switching (mirrors scheduleAutoServerSwitch)
  // -------------------------------------------------------------------------
  const scheduleAutoServerSwitch = useCallback(() => {
    setSelectedServer((prev) => {
      const idx = SERVERS.findIndex((s) => s.serverNumber === prev)
      for (let i = 1; i <= SERVERS.length; i++) {
        const candidate = SERVERS[(idx + i) % SERVERS.length]
        if (
          candidate.serverNumber !== prev &&
          serverStatesRef.current[candidate.serverNumber] !== 'notWorking'
        ) {
          return candidate.serverNumber
        }
      }
      return prev
    })
  }, [])

  // -------------------------------------------------------------------------
  // Reset effect — must stay BEFORE the source-building effect. On every
  // [selectedServer, episode] change it tears down the previous player's
  // listeners and clears the "initial time set" flag.
  // -------------------------------------------------------------------------
  useEffect(() => {
    if (cleanupRef.current) {
      cleanupRef.current()
      cleanupRef.current = null
      eventListenersRef.current = []
    }

    isSavingRef.current = false
    lastSavedTimePositionRef.current = 0
    initialTimeSetRef.current = false

    return () => {
      if (cleanupRef.current) {
        cleanupRef.current()
      }
    }
  }, [selectedServer, episode])

  // -------------------------------------------------------------------------
  // Source building effect — runs AFTER the reset effect, in its own commit,
  // so NetPlayer re-initialises only once the old player was cleaned up.
  // -------------------------------------------------------------------------
  useEffect(() => {
    const server = SERVERS.find((s) => s.serverNumber === selectedServer)
    if (!server) return

    let cancelled = false
    setIsServerLoading(true)

    // The real page awaits a network fetch here; emulate the async hop so the
    // sources land in a later commit (two-phase update).
    Promise.resolve().then(() => {
      if (cancelled) return
      setEmbedUrl([...server.build(episode)])
      setIsMP4(server.kind === 'mp4')
      setIsServerLoading(false)
      log(`loaded server ${server.serverNumber} (${server.serverName}) · ${episode.title}`)
    })

    return () => {
      cancelled = true
    }
  }, [selectedServer, episode, log])

  // -------------------------------------------------------------------------
  // fetchInitialTime (localStorage branch of prod's version)
  // -------------------------------------------------------------------------
  const fetchInitialTime = useCallback(
    async (title: string, releaseDate: string) => {
      const parsedData = readSavedHistory(title, releaseDate)
      let initialTime = 0

      if (parsedData) {
        initialTime = parsedData.savedTime
        if (parsedData && movieDetails.type === 'TV Series' && episode.id !== parsedData.episode?.id) {
          log('New episode detected, resetting time to 0')
          initialTime = 0
        }
      }
      return initialTime
    },
    [episode, log]
  )

  // -------------------------------------------------------------------------
  // checkSkipSegment (mirrors prod)
  // -------------------------------------------------------------------------
  const checkSkipSegment = useCallback(
    (currentTime: number) => {
      if (!skipSegments || movieDetails.type !== 'TV Series') {
        setCurrentSkipSegment(null)
        return
      }

      const timeSinceLastCheck = Math.abs(currentTime - lastSkipCheckTimeRef.current)
      if (timeSinceLastCheck < 3) return
      lastSkipCheckTimeRef.current = currentTime

      const currentTimeMs = currentTime * 1000
      let foundSegment: { type: 'intro' | 'recap'; end: number } | null = null

      if (skipSegments.intro?.end_ms != null) {
        const startMs = skipSegments.intro.start_ms ?? 0
        if (currentTimeMs >= startMs && currentTimeMs <= skipSegments.intro.end_ms) {
          foundSegment = { type: 'intro', end: (skipSegments.intro.end_ms + 500) / 1000 }
        }
      }
      if (skipSegments.recap?.end_ms != null) {
        const startMs = skipSegments.recap.start_ms ?? 0
        if (currentTimeMs >= startMs && currentTimeMs <= skipSegments.recap.end_ms) {
          foundSegment = { type: 'recap', end: (skipSegments.recap.end_ms + 500) / 1000 }
        }
      }

      setCurrentSkipSegment(foundSegment)
    },
    []
  )

  // -------------------------------------------------------------------------
  // handleTimeUpdateNetplayer — passed as `onInit`. Ported from prod.
  // -------------------------------------------------------------------------
  const handleTimeUpdateNetplayer = (player: HTMLVideoElement) => {
    const { id, type, title, image, releaseDate, originalType } = movieDetails
    const now = new Date()
    const dateTime = `${now.getDate()}-${now.getMonth() + 1}-${now.getFullYear()} ${now.getHours()}:${now.getMinutes()}:${now.getSeconds()}`

    let videoStarted = false

    const server = SERVERS.find((s) => s.serverNumber === selectedServer)!
    const { serverNumber } = server

    const videoStartTimeout = setTimeout(() => {
      if (!videoStarted) {
        log('Video did not start within 15 seconds, switching server...')
        setServerStates((prev) => ({ ...prev, [serverNumber]: 'notWorking' }))
        scheduleAutoServerSwitch()
      }
    }, 15000)

    const cleanup = () => {
      try {
        eventListenersRef.current.forEach(({ event, handler }) => {
          try {
            player.removeEventListener(event, handler)
          } catch (e) {
            console.warn('Error removing video event listener:', e)
          }
        })
      } finally {
        eventListenersRef.current = []
        clearTimeout(videoStartTimeout)
      }
    }
    cleanupRef.current = cleanup

    const handleLoadedMetadata = async () => {
      if (!initialTimeSetRef.current) {
        const initialTime = await fetchInitialTime(title, releaseDate)
        log(`Setting player time to: ${fmt(initialTime)}`)
        player.currentTime = initialTime
        initialTimeSetRef.current = true
      }
    }

    const handleTimeUpdate = () => {
      if (!videoStarted) {
        videoStarted = true
        clearTimeout(videoStartTimeout)
        heartbeatRef.current = setInterval(() => {
          /* heartbeat (PostHog dropped in the demo) */
        }, 5 * 60 * 1000)
      }

      if (player.currentTime > 0 && player.duration > 31) {
        const savedTime = player.currentTime >= 5 ? player.currentTime - 5 : player.currentTime
        const dataToSave = {
          title,
          releaseDate: releaseDate.substring(0, 4),
          releaseDateFull: releaseDate,
          type,
          originalType,
          id,
          image,
          savedTime,
          lastVisit: dateTime,
          duration: player.duration,
          selectedServer,
          overview: movieDetails.description,
          vote_average: movieDetails.rating,
          genres: movieDetails.genres_ids,
          media_type: movieDetails.originalType,
          episode: episode || {},
        }

        localStorage.setItem(historyStorageKey(title, releaseDate), JSON.stringify(dataToSave))

        if (
          !isSavingRef.current &&
          (player.currentTime - lastSavedTimePositionRef.current >= 120 ||
            (player.currentTime >= 3 && player.currentTime < 3.2))
        ) {
          lastSavedTimePositionRef.current = player.currentTime
          isSavingRef.current = true
          // Firestore write dropped in the demo (localStorage above already ran).
          isSavingRef.current = false
          log(`saved history ${fmt(savedTime)}`)
        }

        if (player.currentTime > 2) {
          checkSkipSegment(player.currentTime)
        }

        if (movieDetails.type === 'TV Series') {
          const currentSeason = episode.season
          const currentEpisodeNumber = episode.number
          const episodes = seasonData[currentSeason] || []
          const currentIndex = episodes.findIndex((ep) => ep.number === currentEpisodeNumber)
          const nextSeasons = Object.keys(seasonData)
            .map(Number)
            .sort((a, b) => a - b)
            .filter((season) => season > currentSeason)

          const hasCredits = skipSegments?.credits?.start_ms != null
          const creditsStartTime = hasCredits ? (skipSegments.credits.start_ms! - 2000) / 1000 : null
          const creditsBeforeDuration = hasCredits && skipSegments.credits.start_ms! / 1000 < player.duration
          const threshold = creditsBeforeDuration ? creditsStartTime! : 0.92 * player.duration

          setIsNextEpisodeOverlay(
            player.currentTime >= threshold && (currentIndex < episodes.length - 1 || nextSeasons.length > 0)
          )
        }
      }
    }

    player.addEventListener('loadedmetadata', handleLoadedMetadata)
    player.addEventListener('timeupdate', handleTimeUpdate)
    eventListenersRef.current.push(
      { event: 'loadedmetadata', handler: handleLoadedMetadata as EventListener },
      { event: 'timeupdate', handler: handleTimeUpdate as EventListener }
    )

    log(`player init (server ${serverNumber} · ${episode.title})`)
  }

  // -------------------------------------------------------------------------
  // handleHlsInit — passed as `onHlsInit`. Ported from prod (incl. the
  // autoLevelEnabled guards that keep a manual quality pick from being forced).
  // -------------------------------------------------------------------------
  const handleHlsInit = (hls: any) => {
    hlsRef.current = hls
    let goodBandwidthCounter = 0
    let stuckQualityCounter = 0

    const findOptimalLevel = () => {
      const bandwidthKbps = Math.round(hls.bandwidthEstimate / 1000)
      for (let i = hls.levels.length - 1; i >= 0; i--) {
        const levelBitrateKbps = Math.round(hls.levels[i].bitrate / 1000)
        if (bandwidthKbps >= levelBitrateKbps * hlsConfig.bandwidthSafetyFactor) {
          return i
        }
      }
      return 0
    }

    const getTotalFragments = () => {
      if (!hls || !hls.levels || hls.currentLevel === -1) return null
      const currentLevelDetails = hls.levels[hls.currentLevel]?.details
      return currentLevelDetails?.fragments?.length || null
    }

    hls.on(Hls.Events.FRAG_LOADED, function (_event: any, data: any) {
      const bandwidthKbps = Math.round(hls.bandwidthEstimate / 1000)
      const fragLevel = data.frag.level
      const fragHeight = hls.levels[fragLevel]?.height || 0
      const fragStartTime = data.frag.start
      const formattedStartTime = new Date(fragStartTime * 1000).toISOString().substr(14, 5)

      goodBandwidthCounter++
      const message = `📶 Bandwidth #${goodBandwidthCounter}: ${bandwidthKbps.toLocaleString('en-US')}kbps (${fragHeight}p @ ${formattedStartTime})`
      console.log(message)
      setPlayerLog(message)

      if (fragHeight <= hlsConfig.lowQualityThreshold) {
        stuckQualityCounter++
      } else if (fragHeight === 720) {
        stuckQualityCounter++
      } else {
        stuckQualityCounter = 0
      }

      // Skip entirely when the viewer pinned a specific quality manually:
      // hls.js disables auto level selection then (autoLevelEnabled === false).
      if (hls.autoLevelEnabled && goodBandwidthCounter >= hlsConfig.consecutiveGoodMeasurements) {
        const optimalLevel = findOptimalLevel()

        if (
          ((stuckQualityCounter > hlsConfig.stuckQualityThreshold &&
            fragHeight <= hlsConfig.lowQualityThreshold) ||
            (stuckQualityCounter > hlsConfig.stuck720Threshold && fragHeight === 720)) &&
          fragHeight !== 0
        ) {
          console.log(`↩️↩️ Force reset: Quality stuck at ${fragHeight}p for too long`)
          hls.nextLoadLevel = hls.levels.length - 1
          hls.nextAutoLevel = hls.levels.length - 1
          stuckQualityCounter = 0
          hls.loadLevel = optimalLevel
          hls.config.abrEwmaDefaultEstimate = 15000000

          setTimeout(() => {
            if (hls) {
              hls.loadLevel = -1
              console.log('🅰🆄🆃🅾✅Re-enabled ABR after forced quality change')
            }
          }, 10000)
        } else if (optimalLevel > fragLevel) {
          console.log(`>> Forcing quality increase to level ${optimalLevel} (${hls.levels[optimalLevel].height}p)`)
          hls.nextLoadLevel = optimalLevel
          hls.nextAutoLevel = optimalLevel
        }
      }
    })

    hls.on(Hls.Events.FRAG_LOADING, function (_event: any, data: any) {
      const fragSN = data.frag.sn
      const currentTotalFragments = getTotalFragments()
      if (currentTotalFragments && fragSN === currentTotalFragments - 1) {
        console.log(`🚫 Preventing load of last fragment before request (SN: ${fragSN}/${currentTotalFragments})`)
        hls.stopLoad()
        return
      }
    })

    hls.on(Hls.Events.MEDIA_ATTACHED, (_event: any, data: any) => {
      const video = data.media
      const handleSeeking = () => {
        console.log('⏩ Seeking detected — resuming load at', video.currentTime)
        hls.startLoad(video.currentTime)
      }
      video.addEventListener('seeking', handleSeeking)
      hlsRef.current._seekingCleanup = () => {
        video.removeEventListener('seeking', handleSeeking)
      }
    })

    hls.on(Hls.Events.LEVEL_SWITCHED, (_event: any, data: any) => {
      const actualLevel = data.level
      const actualHeight = hls.levels[actualLevel]?.height
      const actualBitrate = Math.round(hls.levels[actualLevel]?.bitrate / 1000)
      const currentTime = hls.media ? Math.round(hls.media.currentTime) : 0
      const formattedTime = new Date(currentTime * 1000).toISOString().substr(14, 5)
      const message = `➡️ Now playing: ${actualHeight}p (${actualBitrate} kbps) @ ${formattedTime}`
      console.log(message)
      setPlayerLogQuality(message)
    })

    const qualityCheckInterval = setInterval(() => {
      if (!hls || hls.destroy) {
        clearInterval(qualityCheckInterval)
        return
      }
      const bandwidthKbps = Math.round(hls.bandwidthEstimate / 1000)
      // Only force an upgrade while ABR is in charge (manual pick = respect it).
      if (
        hls.autoLevelEnabled &&
        bandwidthKbps > hlsConfig.goodBandwidthThreshold &&
        hls.currentLevel < hls.levels.length - 2
      ) {
        const optimalLevel = findOptimalLevel()
        if (optimalLevel > hls.currentLevel) {
          console.log(
            `... Periodic check: Forcing quality increase to level ${optimalLevel} (${hls.levels[optimalLevel].height}p)`
          )
          hls.nextLoadLevel = optimalLevel
          hls.nextAutoLevel = optimalLevel
        }
      }
    }, hlsConfig.qualityCheckInterval)

    if ('mediaSession' in navigator) {
      navigator.mediaSession.metadata = new MediaMetadata({
        artwork: [{ src: movieDetails.backdropImage, sizes: '320x180', type: 'image/jpeg' }],
      })
    }

    hls.on(Hls.Events.FRAG_LOADED, function (_event: any, data: any) {
      try {
        const stats = data.frag?._stats
        if (stats) {
          const chunkSizeMB = (stats.loaded / (1024 * 1024)).toFixed(2)
          const loadTime = ((stats.loading?.end - stats.loading?.start) / 1000).toFixed(2)
          const fragDuration = data.frag?.duration ? ` (duration: ${data.frag.duration.toFixed(2)}s)` : ''
          setChunkLoadingInfo(`🧩 Chunk #${data.frag.sn}: ${chunkSizeMB}MB in ${loadTime}s${fragDuration}`)
        }
      } catch (error) {
        console.warn('Error processing fragment load data:', error)
      }
    })
  }

  // -------------------------------------------------------------------------
  // handleDashInit — passed as `onDashInit`. Ported from prod.
  // -------------------------------------------------------------------------
  const handleDashInit = (dashPlayer: any) => {
    dashRef.current = dashPlayer

    dashPlayer.updateSettings({
      streaming: {
        buffer: {
          stableBufferTime: 20,
          bufferTimeAtTopQuality: 30,
          bufferTimeAtTopQualityLongForm: 60,
          bufferToKeep: 20,
        },
        gaps: { smallGapLimit: 2.5 },
      },
    })

    const video = videoRef.current || dashPlayer.getVideoElement?.()
    let fragmentCount = 0
    let lastQuality: number | null = null

    const getLevel = (index: number) => {
      const info = dashPlayer.getBitrateInfoListFor('video')?.[index]
      return { height: info?.height || 0, kbps: info ? Math.round(info.bitrate / 1000) : 0 }
    }

    dashPlayer.on(DASH_EVENTS.QUALITY_CHANGE_RENDERED, (e: any) => {
      if (e.mediaType !== 'video') return
      const { height, kbps } = getLevel(e.newQuality)
      const time = new Date((video?.currentTime || 0) * 1000).toISOString().slice(11, 19)
      const message = `➡️ [DASH] Now playing: ${height}p (${kbps} kbps) @ ${time}`
      console.log(message)
      setPlayerLogQuality(message)
    })

    dashPlayer.on(DASH_EVENTS.FRAGMENT_LOADING_COMPLETED, (e: any) => {
      const { request, response, error } = e
      if (error || request?.mediaType !== 'video') return
      if (request.type !== 'MediaSegment') return

      const { height, kbps } = getLevel(request.quality)
      if (request.quality !== lastQuality) {
        console.log(`🎚️ [DASH] Downloading: ${height}p (${kbps} kbps)`)
        lastQuality = request.quality
      }

      const throughput = Math.round(dashPlayer.getAverageThroughput('video') || 0).toLocaleString('en-US')
      setPlayerLog(`📶 [DASH] Bandwidth #${++fragmentCount}: ${throughput}kbps (${height}p)`)

      if (response?.byteLength) {
        const sizeMB = (response.byteLength / (1024 * 1024)).toFixed(2)
        const { requestStartDate: start, requestEndDate: end } = request
        const time = start && end ? ` in ${((end - start) / 1000).toFixed(2)}s` : ''
        setChunkLoadingInfo(`🧩 [DASH] Chunk: ${sizeMB}MB${time}`)
      }
    })

    dashPlayer.on(DASH_EVENTS.ERROR, (e: any) => {
      console.error('[DASH] Player error:', e.error)
    })

    if ('mediaSession' in navigator) {
      navigator.mediaSession.metadata = new MediaMetadata({
        artwork: [{ src: movieDetails.backdropImage, sizes: '320x180', type: 'image/jpeg' }],
      })
    }
  }

  // -------------------------------------------------------------------------
  // Episode / server handlers
  // -------------------------------------------------------------------------
  const handleEpisodeChange = useCallback(
    (id: string) => {
      if (id === episodeId) return
      setHasUserDismissedOverlay(false)
      setCurrentSkipSegment(null)
      setIsNextEpisodeOverlay(false)
      log(`episode → ${id}`)
      setEpisodeId(id)
    },
    [episodeId, log]
  )

  const handleServerChange = useCallback(
    (serverNumber: number) => {
      if (serverNumber === selectedServer) return
      setHasUserDismissedOverlay(false)
      setCurrentSkipSegment(null)
      setIsNextEpisodeOverlay(false)
      log(`server → ${serverNumber}`)
      setSelectedServer(serverNumber)
    },
    [selectedServer, log]
  )

  const handleSkipSegment = useCallback(() => {
    const video = videoRef.current
    if (video && currentSkipSegment) {
      video.currentTime = currentSkipSegment.end
    }
    setCurrentSkipSegment(null)
  }, [currentSkipSegment])

  const handleNextEpisode = useCallback(() => {
    const idx = EPISODES.findIndex((e) => e.id === episodeId)
    const next = EPISODES[idx + 1]
    setHasUserDismissedOverlay(false)
    setIsNextEpisodeOverlay(false)
    if (next) {
      log(`next episode → ${next.id}`)
      setEpisodeId(next.id)
    }
  }, [episodeId, log])

  // Clear the last heartbeat interval on unmount.
  useEffect(() => {
    return () => {
      if (heartbeatRef.current) clearInterval(heartbeatRef.current)
    }
  }, [])

  // Ticker so the debug panel shows a live currentTime.
  const [, forceRender] = useState(0)
  useEffect(() => {
    const id = setInterval(() => forceRender((n) => n + 1), 500)
    return () => clearInterval(id)
  }, [])

  const server = SERVERS.find((s) => s.serverNumber === selectedServer)!
  const subtitles = withSubtitles ? subtitlesArray : []
  const savedHistory = readSavedHistory(movieDetails.title, movieDetails.releaseDate)

  // -------------------------------------------------------------------------
  // Overlay (mirrors prod's components.Overlay closure over component state)
  // -------------------------------------------------------------------------
  const components = useMemo(
    () => ({
      Overlay: () => (
        <>
          <Overlay />
          {isServerLoading && (
            <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', pointerEvents: 'none' }}>
              <div style={{ width: 44, height: 44, borderRadius: '50%', border: '4px solid rgba(255,255,255,0.25)', borderTopColor: '#fff', animation: 'spin 1s linear infinite' }} />
            </div>
          )}
          {currentSkipSegment && (
            <button
              onClick={handleSkipSegment}
              style={{ ...overlayButtonStyle, position: 'absolute', right: 24, bottom: 96 }}
            >
              Pular {currentSkipSegment.type === 'intro' ? 'Intro' : 'Resumo'}
            </button>
          )}
          {isNextEpisodeOverlay && !hasUserDismissedOverlay && (
            <div style={{ position: 'absolute', right: 24, bottom: 96, display: 'flex', gap: 8 }}>
              <button onClick={() => setHasUserDismissedOverlay(true)} style={overlayButtonStyle}>
                Cancelar
              </button>
              <button onClick={handleNextEpisode} style={overlayButtonStyle}>
                Seguinte Episódio
              </button>
            </div>
          )}
        </>
      ),
    }),
    [isServerLoading, currentSkipSegment, isNextEpisodeOverlay, hasUserDismissedOverlay, handleSkipSegment, handleNextEpisode]
  )

  return (
    <div
      style={{
        minHeight: '100vh',
        backgroundColor: '#0b0b0d',
        color: '#f2f2f2',
        fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
      }}
    >
      <style>{`@keyframes spin { to { transform: rotate(360deg) } }`}</style>

      {/* Server + episode + switches */}
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 12,
          padding: '16px 24px',
          borderBottom: '1px solid #232326',
          backgroundColor: '#141416',
        }}
      >
        <Row label="Episode">
          {EPISODES.map((ep) => (
            <button key={ep.id} onClick={() => handleEpisodeChange(ep.id)} style={pillStyle(ep.id === episodeId)}>
              S{ep.season}E{ep.number} · {ep.title}
            </button>
          ))}
        </Row>

        <Row label="Server">
          {SERVERS.map((srv) => (
            <button
              key={srv.serverNumber}
              onClick={() => handleServerChange(srv.serverNumber)}
              style={pillStyle(srv.serverNumber === selectedServer)}
              title={serverStates[srv.serverNumber] === 'notWorking' ? 'notWorking' : 'working'}
            >
              {srv.serverName}
              {serverStates[srv.serverNumber] === 'notWorking' ? ' ✗' : ''}
            </button>
          ))}
        </Row>

        <Row label="Options">
          <Toggle checked={autoPlay} onChange={setAutoPlay}>
            autoPlay
          </Toggle>
          <Toggle checked={withSubtitles} onChange={setWithSubtitles}>
            subtitles
          </Toggle>
          <Toggle
            checked={useAutoSource}
            onChange={setUseAutoSource}
            hint="Production always passes useAutoSource={true}. Toggle to compare."
          >
            useAutoSource (prod = true)
          </Toggle>
          <Toggle
            checked={remountPlayer}
            onChange={setRemountPlayer}
            hint="Production never keys NetPlayer. Toggle to compare against a full remount."
          >
            remount on change (prod = false)
          </Toggle>
        </Row>

        <span style={{ fontSize: 12, color: '#7a7a82' }}>{server.description}</span>
      </div>

      {/* Player */}
      <div style={{ padding: 32 }}>
        <div
          style={{
            position: 'relative',
            width: '100%',
            maxWidth: 1100,
            aspectRatio: '16 / 9',
            margin: '0 auto',
            borderRadius: 12,
            overflow: 'hidden',
            backgroundColor: '#000',
          }}
        >
          {embedUrl.length === 0 ? (
            <div
              style={{
                position: 'absolute',
                inset: 0,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: '#5c5c63',
                fontSize: 14,
              }}
            >
              Loading…
            </div>
          ) : (
            <NetPlayer
              key={remountPlayer ? `${selectedServer}-${episodeId}` : undefined}
              ref={videoRef}
              sources={embedUrl}
              subtitles={subtitles}
              skipsegments={skipSegments}
              useAutoSource={useAutoSource}
              hlsConfig={!isMP4 ? HLS_CONFIG : undefined}
              dashConfig={!isMP4 ? DASH_CONFIG : undefined}
              autoPlay={autoPlay}
              onInit={handleTimeUpdateNetplayer}
              i18n={portugueseI18n}
              onHlsInit={handleHlsInit}
              onDashInit={handleDashInit}
              components={components}
              className="object-contain w-full h-full"
            />
          )}
        </div>
      </div>

      {/* Debug panels */}
      <div
        style={{
          maxWidth: 1100,
          margin: '0 auto',
          padding: '0 32px 48px',
          display: 'grid',
          gridTemplateColumns: 'minmax(280px, 1fr) minmax(280px, 1.4fr)',
          gap: 24,
        }}
      >
        <div style={{ fontSize: 13, lineHeight: 1.9, color: '#c7c7cf' }}>
          <div style={{ fontWeight: 600, color: '#9a9aa2', marginBottom: 8 }}>State</div>
          <div>
            Episode: <b>S{episode.season}E{episode.number}</b> · {episode.title} (id={episode.id})
          </div>
          <div>
            Server: <b>{server.serverNumber}</b> · {server.serverName}
          </div>
          <div>Current time: <b>{fmt(videoRef.current?.currentTime)}</b> / {fmt(videoRef.current?.duration)}</div>
          <div>Saved (this title): <b>{fmt(savedHistory?.savedTime)}</b> (episode={savedHistory?.episode?.id ?? '—'})</div>
          <div>initialTimeSet: <b>{String(initialTimeSetRef.current)}</b></div>
          <div style={{ marginTop: 8, color: '#9a9aa2' }}>{playerLog || '—'}</div>
          <div style={{ color: '#6d5efc' }}>{playerLogQuality || '—'}</div>
          <div style={{ color: '#7a7a82' }}>{chunkLoadingInfo || '—'}</div>
          <div style={{ marginTop: 8, color: '#7a7a82' }}>
            sources: {embedUrl.map((s) => `${s.label}(${s.file.split('/').pop()?.slice(0, 16) ?? ''})`).join(', ')}
          </div>
        </div>

        <div>
          <div style={{ fontWeight: 600, color: '#9a9aa2', marginBottom: 8, fontSize: 13 }}>Event log</div>
          <div
            style={{
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
              fontSize: 12,
              color: '#c7c7cf',
              backgroundColor: '#141416',
              border: '1px solid #232326',
              borderRadius: 8,
              padding: '10px 12px',
              maxHeight: 230,
              overflow: 'auto',
            }}
          >
            {eventLog.length === 0 ? (
              <span style={{ color: '#5c5c63' }}>no events yet</span>
            ) : (
              eventLog.map((line, i) => <div key={i}>{line}</div>)
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

export default RealWorldDemo
