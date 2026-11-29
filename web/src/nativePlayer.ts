/**
 * Detects jellyfin-web's own video player, however playback was started (our Play button, SyncPlay, remote control,
 * casting to this browser). jellyfin-web 10.11 inserts `.videoPlayerContainer` as the first child of <body> and opens
 * the player route with history.pushState, which fires no hashchange, so the URL alone is not a reliable signal.
 * FullUI never creates a <video> (trailers are YouTube iframes), so this cannot mistake our own UI for the player.
 */
const PLAYER_SELECTOR = '.videoPlayerContainer, video.htmlvideoplayer';

export function nativePlayerPresent(doc: Document = document): boolean {
  try {
    for (const el of Array.from(doc.querySelectorAll(PLAYER_SELECTOR))) {
      if (el.classList.contains('videoPlayerContainer')) return true;
      const v = el as HTMLVideoElement;
      if (v.currentSrc || v.getAttribute('src')) return true;
    }
  } catch {
    /* a broken DOM must never break FullUI */
  }
  return false;
}

/** SyncPlay websocket messages that mean "playback is about to start or change on this client". */
export function isSyncPlayMessage(msg: unknown): boolean {
  const type = (msg as { MessageType?: unknown } | null)?.MessageType;
  return type === 'SyncPlayGroupUpdate' || type === 'SyncPlayCommand';
}
