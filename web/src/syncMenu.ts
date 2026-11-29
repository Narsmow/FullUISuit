// Opens jellyfin-web's OWN SyncPlay group menu (create / join / leave a watch party) from the FullUI nav.
//
// jellyfin-web 10.11 (src/scripts/libraryMenu.js) puts `.headerSyncButton` in `.skinHeader`, which FullUI hides while it owns
// the screen; the button carries `.hide` when SyncPlay is off for the user. Its click runs groupSelectionMenu.show(button),
// an action sheet in a `.dialogContainer` (z-index 999999, above our overlay) positioned from the button's bounding box.
// So while the menu is being opened the native header is laid out invisibly (class `fui-syncmenu`, see style.css): the
// button then has a real position near the top right and the sheet opens there instead of in the corner.
const MENU_CLASS = 'fui-syncmenu';
const OPEN_WAIT_MS = 6000;

export type SyncMenuResult = 'opened' | 'missing' | 'off';

let cleanup: (() => void) | null = null;

export function nativeSyncButton(doc: Document = document): HTMLElement | null {
  try {
    return doc.querySelector<HTMLElement>('.skinHeader .headerSyncButton') || doc.querySelector<HTMLElement>('.headerSyncButton');
  } catch {
    return null;
  }
}

/** A native dialog (action sheet, prompt...) is open: FullUI must leave its keys alone. */
export function nativeDialogOpen(doc: Document = document): boolean {
  try {
    return !!doc.querySelector('.dialogContainer');
  } catch {
    return false;
  }
}

export function openSyncMenu(): SyncMenuResult {
  const btn = nativeSyncButton();
  if (!btn) return 'missing';
  if (btn.classList.contains('hide')) return 'off';
  cleanup?.();
  const html = document.documentElement;
  html.classList.add(MENU_CLASS);
  let obs: MutationObserver | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const done = () => {
    html.classList.remove(MENU_CLASS);
    obs?.disconnect();
    clearTimeout(timer);
    cleanup = null;
  };
  cleanup = done;
  try {
    // the sheet appears after a server round trip (the group list): un-lay-out the header once it is placed
    obs = new MutationObserver(() => {
      if (nativeDialogOpen()) requestAnimationFrame(() => requestAnimationFrame(done));
    });
    obs.observe(document.body, { childList: true });
    timer = setTimeout(done, OPEN_WAIT_MS);
    void btn.offsetWidth; // apply the layout before jellyfin-web measures the button
    btn.click();
  } catch {
    done();
    return 'missing';
  }
  return 'opened';
}
