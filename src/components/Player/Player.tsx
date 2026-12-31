import * as React from 'react';
import { useVideoState } from '../../contexts/VideoStateContext';
import { Source } from '../../types';
import { mergeDeep, parseNumberFromString } from '../../utils';
import styles from './Player.module.css';
import Hls from 'hls.js';
import DashJS from '../../types/dashjs';
import loadScript from '../../utils/load-script';

const HLS_SCRIPT_URL =
  'https://cdn.jsdelivr.net/npm/hls.js@latest/dist/hls.min.js';
const HLS_VARIABLE_NAME = 'Hls';
const DASH_SCRIPT_URL =
  'https://cdn.jsdelivr.net/npm/dashjs@latest/dist/dash.all.min.js';
const DASH_VARIABLE_NAME = 'dashjs';

export const DEFAULT_DASH_SETTINGS: DashJS.MediaPlayerSettingClass = {
  streaming: {
    buffer: {
      bufferTimeAtTopQuality: 30,
      bufferTimeAtTopQualityLongForm: 60,
      longFormContentDurationThreshold: 600,
      bufferToKeep: 20,
      bufferPruningInterval: 3,
      stableBufferTime: 12,
      initialBufferLevel: 2,
      fastSwitchEnabled: true,
      flushBufferAtTrackSwitch: true,
      useAppendWindow: true,
      setStallState: true,
      stallThreshold: 0.5,
    },
    gaps: {
      jumpGaps: true,
      jumpLargeGaps: true,
      smallGapLimit: 0.3,
      threshold: 0.2,
      enableSeekFix: true,
      enableStallFix: true,
    },
  },
};

export interface PlayerProps extends React.HTMLAttributes<HTMLVideoElement> {
  sources: Source[];
  hlsRef?: React.MutableRefObject<Hls | null>;
  dashRef?: React.MutableRefObject<DashJS.MediaPlayerClass | null>;
  hlsConfig?: Hls['config'];
  dashConfig?: Partial<DashJS.MediaPlayerSettingClass>;
  changeSourceUrl?: (currentSourceUrl: string, source: Source) => string;
  onHlsInit?: (hls: Hls, currentSource: Source) => void;
  onDashInit?: (dash: DashJS.MediaPlayerClass, currentSource: Source) => void;
  onInit?: (videoEl: HTMLVideoElement) => void;
  autoPlay?: boolean;
  preferQuality?: (qualities: string[]) => string;
  /**
   * When true, only the source labeled "auto" (falling back to the first source)
   * is used, and its qualities are detected from the HLS master playlist instead
   * of from the individual source labels.
   * When false (default), every source is treated as a separate selectable quality.
   */
  useAutoSource?: boolean;
}

const shouldPlayHls = (source: Source) =>
  source.file.includes('m3u8') || source.type === 'hls';

const shouldPlayDash = (source: Source) =>
  source.file.includes('mpd') || source.type === 'dash';

const noop = () => {};

const Player = React.forwardRef<HTMLVideoElement, PlayerProps>(
  (
    {
      sources,
      children,
      hlsRef,
      dashRef,
      hlsConfig,
      dashConfig,
      changeSourceUrl,
      onHlsInit = noop,
      onDashInit = noop,
      onInit = noop,
      autoPlay = false,
      preferQuality,
      useAutoSource = false,
      ...props
    },
    ref
  ) => {
    const innerRef = React.useRef<HTMLVideoElement>();
    const hls = React.useRef<Hls | null>(null);
    const dashjs = React.useRef<DashJS.MediaPlayerClass | null>(null);
    const dashReady = React.useRef<boolean>(false);
    const { state, setState } = useVideoState();
    // When useAutoSource is enabled, only the "auto" source is played and its
    // qualities are read from the HLS manifest (handled below).
    const autoSource = React.useMemo(
      () =>
        useAutoSource
          ? sources.find((source) => source.label?.toLowerCase() === 'auto') ||
            sources[0]
          : null,
      [useAutoSource, sources]
    );
    const playerRef = React.useCallback(
      (node) => {
        innerRef.current = node;
        if (typeof ref === 'function') {
          ref(node);
        } else if (ref) {
          (ref as React.MutableRefObject<HTMLVideoElement>).current = node;
        }
      },
      [ref]
    );
    const initQuality = React.useCallback(() => {
      const sortedQualities = sources
        .filter((src) => !!src.label)
        .map((src) => src.label as string)
        .sort((a, b) => parseNumberFromString(b) - parseNumberFromString(a));
      const notDuplicatedQualities: string[] = [
        ...Array.from(new Set<string>(sortedQualities)),
      ];
      setState(() => ({
        qualities: notDuplicatedQualities,
        currentQuality: sortedQualities[0],
        actualPlayingQuality:
          sources.length > 1 ? (sortedQualities[0] || null) : null,
      }));
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [sources]);
    const initPlayer = React.useCallback(
      async (source: Source) => {
        async function _initHlsPlayer() {
          const videoEl = innerRef.current;
          if (!videoEl) return;
          const HlsSDK = await loadScript<typeof Hls>(
            HLS_SCRIPT_URL,
            HLS_VARIABLE_NAME
          );
          if (!videoEl.isConnected) return;
          if (HlsSDK.isSupported()) {
            const _hls: Hls = new HlsSDK({
              // hls.js starts ABR from a conservative 500 kbps estimate and, by
              // default, downloads the lowest rendition first as a bandwidth
              // probe (testBandwidth). That makes "auto" start on a low level and
              // linger there. Providing a realistic estimate and turning the
              // probe off lets ABR pick a high level immediately and adapt down
              // only if the connection is actually slow.
              ...(useAutoSource
                ? {
                    testBandwidth: false,
                    abrEwmaDefaultEstimate: 15000000,
                    startLevel: -1,
                  }
                : {}),
              xhrSetup: (xhr, url) => {
                const requestUrl = changeSourceUrl?.(url, source) || url;
                xhr.open('GET', requestUrl, true);
              },
              ...hlsConfig,
            });
            _hls.subtitleTrack = -1;
            _hls.subtitleDisplay = false;
            if (hlsRef) {
              hlsRef.current = _hls;
            }
            hls.current = _hls;
            _hls.attachMedia(videoEl);
            onHlsInit?.(_hls, source);
            _hls.on(Hls.Events.MEDIA_ATTACHED, () => {
              _hls.loadSource(source.file);
              _hls.on(Hls.Events.MANIFEST_PARSED, () => {
                if (autoPlay) {
                  videoEl
                    .play()
                    .catch(() =>
                      console.error(
                        'User must interact before playing the video.'
                      )
                    );
                }
                if (!useAutoSource && sources.length > 1) {
                  if (_hls.levels?.length) {
                    const currentLevelIdx = _hls.currentLevel;
                    if (currentLevelIdx >= 0 && _hls.levels[currentLevelIdx]?.height) {
                      setState(() => ({
                        actualPlayingQuality: `${_hls.levels[currentLevelIdx].height}`,
                      }));
                    }
                  }
                  return;
                }
                if (!useAutoSource && source.label) {
                  setState((prev) => ({
                    qualities: [source.label!],
                    currentQuality: prev?.currentQuality || source.label!,
                    actualPlayingQuality: source.label!,
                  }));
                  return;
                }
                if (!_hls.levels?.length) return;
                // hls.js keeps `levels` ordered from lowest to highest and its
                // ABR relies on that ordering (maxAutoLevel is the last index).
                // Sorting in place reverses the array hls.js uses internally,
                // which makes ABR pick the lowest rendition as its ceiling and
                // never climb. Build the descending list for the UI from a copy.
                const levels: string[] = [..._hls.levels]
                  .filter((level) => level.height)
                  .sort((a, b) => b.height - a.height)
                  .map((level) => `${level.height}`);
                if (useAutoSource) {
                  // Expose "auto" (ABR follows the connection) plus the concrete
                  // renditions below it, like a regular player.
                  const qualities = ['auto', ...levels];
                  setState((prev) => {
                    const preferred = preferQuality?.(qualities);
                    const currentQuality =
                      (prev.currentQuality &&
                        qualities.includes(prev.currentQuality) &&
                        prev.currentQuality) ||
                      (preferred && qualities.includes(preferred) && preferred) ||
                      'auto';
                    return {
                      qualities,
                      currentQuality,
                      actualPlayingQuality: 'auto',
                    };
                  });
                  return;
                }
                const level = preferQuality?.(levels) || levels[0];
                const currentLevelIdx = _hls.currentLevel;
                const actualQuality =
                  currentLevelIdx >= 0 && _hls.levels[currentLevelIdx]?.height
                    ? `${_hls.levels[currentLevelIdx].height}`
                    : level;
                setState(() => ({
                  qualities: levels,
                  currentQuality: level,
                  actualPlayingQuality: actualQuality,
                }));
              });
              _hls.on(Hls.Events.LEVEL_SWITCHED, (_, data) => {
                const level = _hls.levels[data.level];
                if (level?.height) {
                  setState(() => ({
                    actualPlayingQuality: `${level.height}`,
                  }));
                }
              });
            });

            //----REMOVED THIS SECTIONS SO M3U8 EMBEDDED SUBTITLES WONT OVERRIDE EXTERNAL SUBTITLES----

            // _hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, (_, event) => {
            //   const modifiedSubtitles = event.subtitleTracks.map(
            //     (track, index) => ({
            //       file: track.details?.fragments?.[0].url || track.url,
            //       lang: track.lang || index.toString(),
            //       language: track.name,
            //     })
            //   );
            //   setState(() => ({
            //     subtitles: modifiedSubtitles,
            //     currentSubtitle: modifiedSubtitles[0]?.lang,
            //   }));
            // });
            _hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, (_, event) => {
              const nameCount = new Map<string, number>();
              const modifiedAudios = event.audioTracks.map((track, index) => {
                const baseName = track.name || track.lang || 'Audio';
                const count = nameCount.get(baseName) || 0;
                nameCount.set(baseName, count + 1);

                const languageName =
                  count > 0 ? `${baseName} ${count + 1}` : baseName;

                return {
                  lang: `${track.lang || 'audio'}-${index}`,
                  language: languageName,
                };
              });

              setState((prev) => {
                 const currentAudio = prev.currentAudio;
                 let matchedAudio = modifiedAudios.find(
                   (a) => a.lang === currentAudio
                 );

                 // If no exact match (e.g. index changed between episodes), try matching by base language
                 if (!matchedAudio && currentAudio) {
                   const baseLang = currentAudio.split('-')[0];
                   matchedAudio = modifiedAudios.find(
                     (a) => a.lang.split('-')[0] === baseLang
                   );
                 }

                 return {
                   ...prev,
                   audios: modifiedAudios,
                   currentAudio: matchedAudio
                     ? matchedAudio.lang
                     : modifiedAudios[_hls.audioTrack >= 0 ? _hls.audioTrack : 0]
                         ?.lang || null,
                 };
               });
            });
            _hls.on(Hls.Events.ERROR, function (event, data) {
              console.log('ERROR:', event, data);
              if (data.fatal) {
                switch (data.type) {
                  case Hls.ErrorTypes.NETWORK_ERROR:
                    _hls.startLoad();
                    break;
                  case Hls.ErrorTypes.MEDIA_ERROR:
                    _hls.recoverMediaError();
                    break;
                }
              }
            });
          } else if (
            videoEl.canPlayType('application/vnd.apple.mpegurl')
          ) {
            videoEl.src = source.file;
          }
        }
        async function _initDashPlayer() {
          const videoEl = innerRef.current;
          if (!videoEl) return;
          const DashSDK = await loadScript<typeof DashJS>(
            DASH_SCRIPT_URL,
            DASH_VARIABLE_NAME
          );
          if (!videoEl.isConnected) return;
          dashReady.current = false;
          const player = DashSDK.MediaPlayer().create();
          dashjs.current = player;
          if (dashRef) {
            dashRef.current = player;
          }
          const useSourceLabel = !!source.label && sources.length === 1;
          const handleStreamInitialized = () => {
            try {
              if (!player || dashjs.current !== player) return;
              const bitrates = player.getBitrateInfoListFor('video');
              if (!bitrates?.length) return;
              dashReady.current = true;
              if (useAutoSource) {
                // DASH in auto-source mode only ever exposes a single "auto"
                // entry; dash.js ABR follows the connection underneath.
                setState(() => ({
                  qualities: ['auto'],
                  currentQuality: 'auto',
                  actualPlayingQuality: 'auto',
                }));
                return;
              }
              if (sources.length > 1) {
                const currentIdx = player.getQualityFor('video');
                if (currentIdx >= 0 && bitrates[currentIdx]?.height) {
                  setState(() => ({
                    actualPlayingQuality: bitrates[currentIdx].height.toString(),
                  }));
                }
                return;
              }
              if (useSourceLabel) {
                setState((prev) => ({
                  qualities: [source.label!],
                  currentQuality: prev?.currentQuality || source.label!,
                  actualPlayingQuality: source.label!,
                }));
              } else {
                const qualities = bitrates.map(
                  (bitrate) => bitrate.height.toString()
                );
                const bestQuality = (() => {
                  const quality = bitrates.find((bitrate) => {
                    const q =
                      state.currentQuality || preferQuality?.(qualities);
                    if (!q) return false;
                    return bitrate.height === parseNumberFromString(q);
                  });
                  if (quality) return quality;
                  return bitrates[bitrates.length - 1];
                })();
                if (
                  bestQuality &&
                  (bestQuality.qualityIndex === 0 || bestQuality.qualityIndex)
                ) {
                  try {
                    player.setQualityFor('video', bestQuality.qualityIndex);
                  } catch (err) {
                    console.warn('Dash setQualityFor failed:', err);
                  }
                }
                const currentIdx = player.getQualityFor('video');
                const actualHeight =
                  (currentIdx >= 0 && bitrates[currentIdx]?.height?.toString()) ||
                  bestQuality?.height?.toString() ||
                  qualities[0];
                setState((prev) => ({
                  qualities,
                  currentQuality:
                    prev?.currentQuality ||
                    bestQuality?.height?.toString() ||
                    qualities[0],
                  actualPlayingQuality: actualHeight,
                }));
              }
            } catch (err) {
              console.warn('Dash stream init handler failed:', err);
            }
          };
          const handleQualityChanged = (e: any) => {
            try {
              if (!player || dashjs.current !== player) return;
              if (e.mediaType !== 'video') return;
              const bitrates = player.getBitrateInfoListFor('video');
              if (!bitrates?.length) return;
              const idx = e.newQuality ?? player.getQualityFor('video');
              if (idx >= 0 && bitrates[idx]?.height) {
                setState(() => ({
                  actualPlayingQuality: bitrates[idx].height.toString(),
                }));
              }
            } catch (err) {
              console.warn('Dash quality change handler failed:', err);
            }
          };
          player.on(
            'streamInitialized',
            handleStreamInitialized
          );
          player.on(
            'qualityChanged',
            handleQualityChanged
          );
          const mergedSettings: DashJS.MediaPlayerSettingClass = mergeDeep(
            {},
            DEFAULT_DASH_SETTINGS,
            dashConfig ?? {},
            {
              streaming: {
                // Keep ABR enabled for "auto" (a single labelled source or
                // useAutoSource); otherwise quality is pinned manually.
                abr: {
                  autoSwitchBitrate: { video: useSourceLabel || useAutoSource },
                },
              },
            }
          );
          player.updateSettings(mergedSettings);
          player.initialize();
          player.setAutoPlay(autoPlay || false);
          player.attachView(videoEl);
          player.attachSource(source.file);
          onDashInit?.(player, source);
        }
        const videoEl = innerRef.current;
        if (!videoEl) return;
        onInit?.(videoEl);
        if (hls.current) {
          try {
            hls.current.destroy();
          } catch (err) {
            console.warn('Hls destroy failed:', err);
          }
          hls.current = null;
        }
        if (dashjs.current) {
          try {
            dashjs.current.reset();
          } catch (err) {
            console.warn('Dash reset failed:', err);
          }
          dashjs.current = null;
        }
        dashReady.current = false;
        if (shouldPlayHls(source)) {
          _initHlsPlayer();
        } else if (shouldPlayDash(source)) {
          _initDashPlayer();
        } else {
          if (videoEl.src) {
            videoEl.pause();
          }
          videoEl.src = source.file;
          videoEl.load();
          if (autoPlay) {
            // The `autoplay` attribute only fires once per element and is not
            // re-armed after a programmatic src change (and we just paused the
            // element), so the new source would otherwise stay paused. Start
            // playback explicitly, mirroring the HLS MANIFEST_PARSED behaviour.
            videoEl
              .play()
              .catch(() =>
                console.error('User must interact before playing the video.')
              );
          }
          if (useAutoSource) {
            // Non-manifest sources (e.g. an MP4) have no renditions to detect,
            // but with useAutoSource they still expose the single "auto" entry
            // so the quality menu is not left empty.
            setState(() => ({
              qualities: ['auto'],
              currentQuality: 'auto',
              actualPlayingQuality: 'auto',
            }));
          } else if (source.label) {
            setState(() => ({
              actualPlayingQuality: source.label!,
            }));
          }
        }
      },
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [sources]
    );
    React.useEffect(() => {
      const cancelled = { current: false };
      const source =
        autoSource ||
        sources.find((source) => source.label === state?.currentQuality) ||
        sources[0];
      initPlayer(source);
      // If the sources have multiple m3u8 urls, then we have to handle quality ourself (because hls.js only handle quality with playlist url).
      // Same with the sources that have multiple mp4 urls.
      if (!useAutoSource && (!shouldPlayHls(source) || sources.length > 1)) {
        initQuality();
      }
      return () => {
        cancelled.current = true;
        if (hls.current) {
          try {
            hls.current.destroy();
          } catch (err) {
            console.warn('Hls destroy failed:', err);
          }
          hls.current = null;
        }
        if (dashjs.current) {
          try {
            dashjs.current.reset();
          } catch (err) {
            console.warn('Dash reset failed:', err);
          }
          dashjs.current = null;
        }
        dashReady.current = false;
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [sources]);
    React.useEffect(() => {
      const videoRef = innerRef.current;
      if (!videoRef) return;
      if (!state?.qualities.length) return;
      const currentQuality = state?.currentQuality;
      const source =
        autoSource ||
        sources.find((source) => source.label === currentQuality) ||
        sources[0];
      // If the sources contain only one m3u8 url, then it maybe is a playlist.
      if (shouldPlayHls(source) && (sources.length === 1 || useAutoSource)) {
        // Check if the playlist gave us qualities.
        if (!hls?.current?.levels?.length) return;
        if (!currentQuality) return;
        // "auto" hands level selection back to hls.js (ABR) so it follows the
        // user's connection again instead of staying pinned to a forced level.
        if (useAutoSource && currentQuality === 'auto') {
          if (!hls.current.autoLevelEnabled) {
            hls.current.currentLevel = -1;
          }
          return;
        }
        // Handle changing quality.
        const index = hls.current.levels.findIndex(
          (level) =>
            level.height === parseNumberFromString(state.currentQuality!)
        );
        if (index === -1) return;
        hls.current.currentLevel = index;
        const selectedLevel = hls.current.levels[index];
        if (selectedLevel?.height) {
          setState(() => ({
            actualPlayingQuality: `${selectedLevel.height}`,
          }));
        }
        return;
      }
      if (shouldPlayDash(source) && (sources.length === 1 || useAutoSource)) {
        if (!dashjs.current) return;
        if (!dashReady.current) return;
        let bitrates: DashJS.BitrateInfo[] = [];
        try {
          bitrates = dashjs.current.getBitrateInfoListFor('video');
        } catch (err) {
          console.warn('Dash getBitrateInfoListFor failed:', err);
          return;
        }
        // Check if the playlist gave us qualities.
        if (!bitrates?.length) return;
        if (!currentQuality) return;
        // "auto" hands quality selection back to dash.js (ABR) so it follows
        // the user's connection instead of staying pinned to a level.
        if (useAutoSource && currentQuality === 'auto') {
          try {
            dashjs.current.updateSettings({
              streaming: { abr: { autoSwitchBitrate: { video: true } } },
            });
          } catch (err) {
            console.warn('Dash enable ABR failed:', err);
          }
          return;
        }
        const choseBitrate = bitrates.find(
          (bitrate) =>
            bitrate.height === parseNumberFromString(state.currentQuality!)
        );
        if (!choseBitrate?.qualityIndex && choseBitrate?.qualityIndex !== 0) {
          return;
        }
        // Handle changing quality.
        try {
          dashjs.current.setQualityFor('video', choseBitrate.qualityIndex);
        } catch (err) {
          console.warn('Dash setQualityFor failed:', err);
        }
        if (choseBitrate?.height) {
          setState(() => ({
            actualPlayingQuality: choseBitrate.height.toString(),
          }));
        }
        return;
      }
      // With useAutoSource there is only the single "auto" source, so there is
      // nothing to switch to for non-manifest sources (and re-initialising the
      // player would restart playback from the beginning).
      if (useAutoSource) return;
      const beforeChangeTime = videoRef.currentTime;
      const qualitySource = sources.find(
        (source) => source.label === state.currentQuality
      );
      if (!qualitySource) return;
      if (qualitySource.label) {
        setState(() => ({
          actualPlayingQuality: qualitySource.label!,
        }));
      }
      initPlayer(qualitySource);
      const handleQualityChange = () => {
        videoRef.currentTime = beforeChangeTime;
        videoRef.play();
      };
      videoRef.addEventListener('canplay', handleQualityChange, {
        once: true,
      });
      return () => {
        videoRef.removeEventListener('canplay', handleQualityChange);
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [state?.currentQuality]);
    React.useEffect(() => {
      const videoRef = innerRef.current;
      if (!videoRef) return;
      if (!state?.audios.length) return;
      if (!hls?.current) return;
      const currentAudio = state?.currentAudio;
      if (!currentAudio) return;
      const currentAudioTrack = state.audios.findIndex(
        (audio) => audio.lang === currentAudio
      );
      if (currentAudioTrack !== -1 && hls.current.audioTrack !== currentAudioTrack) {
        hls.current.audioTrack = currentAudioTrack;
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [state?.currentAudio, state?.audios]);
    return (
      <video
        ref={playerRef}
        autoPlay={autoPlay}
        preload="auto"
        className={styles.video}
        playsInline
        crossOrigin="anonymous"
        {...props}
      >
        {children}
      </video>
    );
  }
);

Player.displayName = 'Player';

export default Player;
