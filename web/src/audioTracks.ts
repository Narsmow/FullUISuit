// Audio track button for the native player's control bar. Pure helpers live here; playerAssist.ts
// mounts the button (it already knows which item is playing and keeps every native-safety rule).

export interface AudioTrack {
  index: number;
  title: string;
  isDefault: boolean;
}

interface RawStream {
  Type?: unknown;
  Index?: unknown;
  DisplayTitle?: unknown;
  Language?: unknown;
  Codec?: unknown;
  Channels?: unknown;
  IsDefault?: unknown;
}

/** Audio streams of a Jellyfin item (`GET Users/{uid}/Items/{id}`), in file order. Unknown shapes give []. */
export function parseAudioTracks(item: unknown): AudioTrack[] {
  const it = item as { MediaSources?: Array<{ MediaStreams?: unknown }>; MediaStreams?: unknown } | null;
  const streams = it?.MediaSources?.[0]?.MediaStreams ?? it?.MediaStreams;
  if (!Array.isArray(streams)) return [];
  const out: AudioTrack[] = [];
  for (const s of streams as RawStream[]) {
    if (!s || s.Type !== 'Audio' || typeof s.Index !== 'number' || !Number.isInteger(s.Index)) continue;
    const fallback = [s.Language, s.Codec, typeof s.Channels === 'number' ? `${s.Channels}ch` : '']
      .filter((x) => typeof x === 'string' && x)
      .join(' ');
    const title = typeof s.DisplayTitle === 'string' && s.DisplayTitle.trim() ? s.DisplayTitle.trim() : fallback;
    out.push({ index: s.Index, title: title || `#${out.length + 1}`, isDefault: s.IsDefault === true });
  }
  return out;
}

/** The audio stream index this device is playing for the item, from `GET Sessions?DeviceId=`; null when unknown. */
export function currentAudioIndex(sessions: unknown, itemId: string): number | null {
  if (!Array.isArray(sessions)) return null;
  const want = itemId.replace(/-/g, '').toLowerCase();
  for (const s of sessions) {
    const id = s?.NowPlayingItem?.Id;
    const idx = s?.PlayState?.AudioStreamIndex;
    if (typeof id === 'string' && id.replace(/-/g, '').toLowerCase() === want && Number.isInteger(idx)) return idx;
  }
  return null;
}

/** Track to mark as current: what the session reports, else the file's default, else the first. */
export function pickCurrent(tracks: AudioTrack[], sessionIndex: number | null): number | null {
  if (!tracks.length) return null;
  if (sessionIndex !== null && tracks.some((t) => t.index === sessionIndex)) return sessionIndex;
  return (tracks.find((t) => t.isDefault) ?? tracks[0]).index;
}
