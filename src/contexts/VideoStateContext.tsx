/* eslint-disable react/prop-types */
import React, { useCallback, useContext, useEffect, useMemo } from 'react';
import { Audio, Subtitle } from '../types';
import { isInArray } from '../utils';
import { useVideoProps } from './VideoPropsContext';

export interface VideoState {
  subtitles: Subtitle[];
  qualities: string[];
  currentQuality: string | null;
  actualPlayingQuality: string | null;
  currentSubtitle: string | null;
  isSubtitleDisabled: boolean;
  currentAudio: string | null;
  audios: Audio[];
}

type StateSelector = (currentState: VideoState) => Partial<VideoState>;

type UpdateStateAction = (stateSelector: StateSelector) => void;

interface VideoContextProps {
  state: VideoState;
  setState: UpdateStateAction;
}

interface VideoContextProviderProps {
  defaultState?: Partial<VideoState>;
}

const defaultVideoState: VideoState = {
  subtitles: [],
  qualities: [],
  audios: [],
  currentQuality: null,
  actualPlayingQuality: null,
  currentSubtitle: null,
  currentAudio: null,
  isSubtitleDisabled: false,
};

export const VideoStateContext = React.createContext<VideoContextProps>({
  state: defaultVideoState,
  setState: () => {},
});

const LOCALSTORAGE_KEY = 'netplayer_video_settings';

function getLangCode(lang: string | null | undefined): string | null {
  if (!lang) return null;
  const match = lang.match(/^\(([^)]+)\)/);
  if (!match) return lang;
  const inside = match[1].trim();
  const parts = inside.split(/\s+/);
  if (parts.length > 1 && parts[parts.length - 1].match(/^v\d+$/i)) {
    // If the last part is a version like "v1", "v2", etc., exclude it
    return parts.slice(0, -1).join(' ');
  }
  return inside;
}

export const VideoStateContextProvider: React.FC<VideoContextProviderProps> = ({
  children,
}) => {
  const props = useVideoProps();
  const defaultQualities = useMemo(
    () =>
      // With useAutoSource the qualities come from the HLS manifest, so the
      // per-source labels must not be seeded here.
      props.useAutoSource
        ? []
        : props.sources
            .filter((source) => source.label)
            .map((source) => source.label!),
    [props.sources, props.useAutoSource]
  );
  const defaultState = useMemo(
    () => ({
      currentSubtitle: props.subtitles[0]?.lang,
      subtitles: props.subtitles,
      qualities: defaultQualities,
    }),
    [props.subtitles, defaultQualities]
  );
  const getState = useCallback(() => {
    const rawSettings = localStorage.getItem(LOCALSTORAGE_KEY);
    const newState = {
      ...defaultVideoState,
      ...defaultState,
      ...props?.defaultVideoState,
    };
    if (!rawSettings) return newState;
    const settings: Partial<VideoState> = JSON.parse(rawSettings);
    const langAudios = newState.audios
      .filter((a) => a?.lang)
      .map((a) => a.lang);
    const langSubtitles = newState.subtitles
      .filter((a) => a?.lang)
      .map((s) => s.lang);
    const langQualities = newState.qualities;
    // When useAutoSource is set, the qualities come from the HLS manifest and
    // ABR owns level selection. A resolution persisted by a previous session or
    // another source mode must NOT pin the level, so always start from "auto".
    const restoredQuality = props.useAutoSource
      ? newState.currentQuality
      : isInArray(settings?.currentQuality, langQualities)
      ? (settings.currentQuality as string) || null
      : langQualities.length === 0
      ? // Qualities not yet known (e.g. HLS/DASH manifest hasn't loaded, or
        // source has no label). Only accept numeric resolutions from storage;
        // discard "auto" / non-numeric markers since they only make sense in
        // multi-source setups where qualities would already be populated.
        /^\d+$/.test(settings?.currentQuality ?? '')
        ? (settings.currentQuality as string)
        : newState.currentQuality
      : newState.currentQuality;
    const filteredSettings = {
      currentAudio:
        isInArray(settings?.currentAudio, langAudios) || langAudios.length === 0
          ? (settings.currentAudio as string) || null
          : newState.currentAudio,
      currentQuality: restoredQuality,
    };

    let currentSubtitle: string | null;
    if (isInArray(settings?.currentSubtitle, langSubtitles) || langSubtitles.length === 0) {
      currentSubtitle = (settings.currentSubtitle as string) || null;
    } else {
      // Smart matching logic
      const savedSubtitle = settings?.currentSubtitle;
      const savedBase = getLangCode(savedSubtitle);
      if (savedBase) {
        // Find the first subtitle with matching base language code
        const matchingSub = newState.subtitles.find(
          (s) => getLangCode(s.lang) === savedBase
        );
        if (matchingSub) {
          currentSubtitle = matchingSub.lang;
        } else {
          currentSubtitle = newState.currentSubtitle;
        }
      } else {
        currentSubtitle = newState.currentSubtitle;
      }
    }

    return { ...newState, ...filteredSettings, currentSubtitle };
  }, [defaultState, props?.defaultVideoState]);
  const [state, setState] = React.useState<VideoState>(getState);
  const prevSourcesRef = React.useRef(props.sources);

  useEffect(() => {
    const newState = getState();
    const currentSourcesStr = JSON.stringify(props.sources);
    const prevSourcesStr = JSON.stringify(prevSourcesRef.current);
    const sourcesChanged = currentSourcesStr !== prevSourcesStr;

    setState((prev) => ({
      ...prev,
      ...newState,
      // Qualities/currentQuality are discovered at runtime (HLS/DASH manifest
      // levels or the "auto" entry), so the empty defaults must not overwrite
      // them when an unrelated prop changes (e.g. subtitles). Reset them only
      // when the sources themselves change so the Player can repopulate them.
      //
      // With useAutoSource the Player is the single source of truth for the
      // quality list, and a non-manifest source (e.g. an MP4) sets it
      // synchronously in the same commit — the empty default must never wipe it,
      // otherwise the quality menu is left with no "auto" entry.
      qualities: props.useAutoSource
        ? prev.qualities
        : sourcesChanged || newState.qualities.length > 0
        ? newState.qualities
        : prev.qualities,
      currentQuality:
        sourcesChanged || newState.currentQuality
          ? newState.currentQuality
          : prev.currentQuality,
      // If sources have changed (new episode), reset audios.
      // Otherwise, preserve the current detected audios to avoid disappearing UI on re-renders.
      audios: sourcesChanged ? newState.audios : (prev.audios.length > 0 ? prev.audios : newState.audios),
      // actualPlayingQuality is tracked at runtime by the Player (HLS/DASH level swaps).
      // When sources CHANGE, reset it to null so the Player can set a fresh value for the new source.
      // When sources HAVEN'T changed (e.g. subtitles prop update), preserve the live value to avoid UI flickering.
      actualPlayingQuality: sourcesChanged
        ? newState.actualPlayingQuality
        : (prev.actualPlayingQuality ?? newState.actualPlayingQuality),
    }));

    prevSourcesRef.current = props.sources;
  }, [getState, props.sources]);
  useEffect(() => {
    const {
      currentAudio,
      currentQuality,
      currentSubtitle,
      isSubtitleDisabled,
      subtitles,
    } = state;
    
    // Track if this is a fallback selection
    const isFallbackSelection = (() => {
      // Get the previous settings from localStorage
      const rawSettings = localStorage.getItem(LOCALSTORAGE_KEY);
      if (!rawSettings) return false;
      
      const settings = JSON.parse(rawSettings);
      const savedSubtitle = settings?.currentSubtitle;
      
      // If there's no saved subtitle, this isn't a fallback
      if (!savedSubtitle) return false;
      
      // If the current subtitle is already in localStorage, it's not a fallback
      if (savedSubtitle === currentSubtitle) return false;
      
      // If the current subtitle is the first one AND we're in the smart matching logic path
      // where no matching subtitle was found, then it's a fallback
      if (currentSubtitle === subtitles[0]?.lang) {
        const savedBase = getLangCode(savedSubtitle);
        if (savedBase) {
          // Check if there's any subtitle with matching base language
          const matchingSub = subtitles.find(
            (s) => getLangCode(s.lang) === savedBase
          );
          // If no matching subtitle was found, this is a fallback selection
          return !matchingSub;
        }
      }
      
      return false;
    })();
    const rawSettings = localStorage.getItem(LOCALSTORAGE_KEY);
    const previousSettings = rawSettings ? JSON.parse(rawSettings) : {};
    const shouldPreserveSubtitle =
      !!currentSubtitle?.match(/\(sem fonte\)/i) || isFallbackSelection;

    localStorage.setItem(
      LOCALSTORAGE_KEY,
      JSON.stringify({
        ...previousSettings,
        currentAudio,
        currentQuality,
        currentSubtitle: shouldPreserveSubtitle
          ? previousSettings.currentSubtitle ?? null
          : currentSubtitle,
        isSubtitleDisabled,
      })
    );
  }, [state]);
  const updateState: UpdateStateAction = (stateSelector) => {
    setState((prev) => ({ ...prev, ...stateSelector(prev) }));
  };
  return (
    <VideoStateContext.Provider value={{ state, setState: updateState }}>
      {children}
    </VideoStateContext.Provider>
  );
};

export const useVideoState = () => {
  return useContext(VideoStateContext);
};
