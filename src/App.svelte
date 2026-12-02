<script lang="ts">
  import { tick } from 'svelte';
  import {
    buildLibraryBackup,
    parseLibraryBackup,
    restoreLibrary,
    serializeLibraryBackup,
    type LibraryBackup,
    type RestoreMode
  } from './core/backup';
  import {
    createBridge,
    type BridgeSongPatch,
    type BridgeSongSummary,
    type BridgeState,
    type BridgeStatus
  } from './core/bridge';
  import {
    LIBRARY_OPEN_TIMEOUT_MS,
    openLibraryDb,
    type LibraryStore,
    type SongEntry
  } from './core/db';
  import { config } from './core/config';
  import { clearDocumentHash, readDocumentFromHash } from './core/deeplink';
  import { downloadFile } from './core/download';
  import type { FitStatus } from './core/fit';
  import { parseChordPro } from './core/chordpro';
  import { DEMO_SONG } from './core/demo';
  import {
    contentMatches,
    createSong,
    duplicateSong,
    initLibrary,
    NEW_SONG_SOURCE,
    removeSong,
    songTitle,
    sortSongs,
    withTitle
  } from './core/library';
  import { loadLegacyState } from './core/persistence';
  import { sanitizeSettings, withTranspose, type SongSettings } from './core/settings';
  import { songbookPages, type SongbookDraft } from './core/songbook';
  import {
    ensurePersistentStorage,
    checkPersistentStorage,
    type PersistenceState
  } from './core/storage';
  import { withTimeout } from './core/timeout';
  import { transposedForDisplay } from './core/transpose';
  import EditorPane from './ui/EditorPane.svelte';
  import LibraryRestoreDialog from './ui/LibraryRestoreDialog.svelte';
  import PreviewPane from './ui/PreviewPane.svelte';
  import PrintGuardDialog from './ui/PrintGuardDialog.svelte';
  import Sidebar from './ui/Sidebar.svelte';
  import SongbookDialog from './ui/SongbookDialog.svelte';
  import SongbookPrint from './ui/SongbookPrint.svelte';
  import Toolbar from './ui/Toolbar.svelte';

  const shared = readDocumentFromHash(location.hash);
  if (shared) clearDocumentHash();
  const ephemeral = shared !== null;

  let ready = $state(ephemeral);
  let libraryError = $state(false);
  let store = $state.raw<LibraryStore | null>(null);
  let songs = $state<SongEntry[]>([]);
  let activeId = $state('');
  let sidebarOpen = $state(true);
  let songbookOpen = $state(false);
  let songbookDraft = $state<SongbookDraft | null>(null);
  let fitStatus = $state<FitStatus | 'pending'>('pending');
  let printGuard = $state<{ kind: 'song' | 'songbook'; titles: string[] } | null>(null);
  let persistence = $state<PersistenceState>('pending');
  let pendingRestore = $state<{ backup: LibraryBackup; filename: string } | null>(null);
  let restoring = $state(false);
  let restoreError = $state<string | null>(null);
  let notice = $state<string | null>(null);
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  let persistenceRequested = false;

  let source = $state(shared?.source ?? DEMO_SONG);
  let settings = $state<SongSettings>(sanitizeSettings(shared?.settings));
  /** Ceiling for the manual text size, reported by the preview's fit. */
  let fitTextMax = $state(config.layout.textPtMax);
  let doc = $derived(parseChordPro(source));
  let display = $derived(transposedForDisplay(doc, settings.transpose));

  const orderedSongs = $derived(sortSongs(songs));
  const listItems = $derived(
    orderedSongs.map((song) => ({
      id: song.id,
      title: songTitle(song.source),
      active: song.id === activeId
    }))
  );

  const bookPages = $derived(songbookDraft ? songbookPages(songbookDraft, songs) : []);

  if (!ephemeral) {
    void (async () => {
      try {
        store = await withTimeout(
          openLibraryDb(),
          LIBRARY_OPEN_TIMEOUT_MS,
          'Library open timed out'
        );
        const state = await initLibrary(store, loadLegacyState(), DEMO_SONG);
        songs = state.songs;
        activeId = state.activeId;
        sidebarOpen = state.sidebarOpen;
        fitTextMax = config.layout.textPtMax;
        const active = state.songs.find((song) => song.id === state.activeId);
        if (active) {
          source = active.source;
          settings = active.settings;
        }
        void checkPersistentStorage().then((result) => {
          if (!persistenceRequested) persistence = result;
        });
      } catch (error) {
        libraryError = true;
        persistence = 'error';
        console.error('[spartito] library unavailable, changes will not be saved:', error);
      } finally {
        ready = true;
      }
    })();
  }

  function saveSong(id: string, nextSource: string, nextSettings: SongSettings): Promise<void> {
    if (!store) return Promise.resolve();
    const entry = songs.find((song) => song.id === id);
    if (!entry || contentMatches(entry, nextSource, nextSettings)) return Promise.resolve();
    requestPersistence();
    const updated: SongEntry = {
      ...entry,
      source: nextSource,
      settings: { ...nextSettings },
      updatedAt: Date.now()
    };
    songs = songs.map((song) => (song.id === id ? updated : song));
    return store.putSong(updated);
  }

  function flushActive(): Promise<void> {
    if (!store || !activeId) return Promise.resolve();
    return saveSong(activeId, source, settings);
  }

  function selectSong(id: string) {
    if (id === activeId) return;
    const target = songs.find((song) => song.id === id);
    if (!target) return;
    void flushActive();
    clearTimeout(saveTimer);
    activeId = id;
    fitTextMax = config.layout.textPtMax;
    source = target.source;
    settings = target.settings;
    void store?.putMeta('activeId', id);
  }

  function addSong(initial?: { source: string; settings?: Partial<SongSettings> }) {
    const merged = initial?.settings
      ? sanitizeSettings({ ...settings, ...initial.settings })
      : { ...settings, transpose: 0 };
    const song = createSong(initial?.source ?? NEW_SONG_SOURCE, merged);
    if (store && activeId) {
      requestPersistence();
      void flushActive();
      clearTimeout(saveTimer);
      songs = [...songs, song];
      void store.putSong(song);
      activeId = song.id;
      fitTextMax = config.layout.textPtMax;
      source = song.source;
      settings = song.settings;
      void store.putMeta('activeId', song.id);
      return;
    }
    // No library (shared document): just load the content.
    fitTextMax = config.layout.textPtMax;
    source = song.source;
    settings = song.settings;
  }

  function duplicate(id: string) {
    const target = songs.find((song) => song.id === id);
    if (!target) return;
    requestPersistence();
    const copy = duplicateSong(target);
    songs = [...songs, copy];
    void store?.putSong(copy);
    if (store) selectSong(copy.id);
  }

  function rename(id: string, title: string) {
    const clean = title.trim();
    const target = songs.find((song) => song.id === id);
    if (!target || !clean) return;
    requestPersistence();
    const nextSource = withTitle(target.source, clean);
    const updated: SongEntry = { ...target, source: nextSource, updatedAt: Date.now() };
    songs = songs.map((song) => (song.id === id ? updated : song));
    void store?.putSong(updated);
    if (id === activeId) source = nextSource;
  }

  async function remove(id: string) {
    const target = songs.find((song) => song.id === id);
    if (!target) return;
    if (!confirm(`Delete "${songTitle(target.source)}"?`)) return;
    if (!store) return;
    requestPersistence();

    // Flush the active song first, then drop any pending autosave so it
    // cannot rewrite (or resurrect) the deleted one.
    await flushActive();
    clearTimeout(saveTimer);

    const result = await removeSong(store, songs, id, activeId, {
      ...settings,
      transpose: 0
    });
    songs = result.songs;
    if (result.removedActive) {
      const next = result.songs.find((song) => song.id === result.activeId) ?? result.songs[0];
      activeId = next.id;
      fitTextMax = config.layout.textPtMax;
      source = next.source;
      settings = next.settings;
      void store.putMeta('activeId', next.id);
    }
  }

  function toggleSidebar() {
    sidebarOpen = !sidebarOpen;
    void store?.putMeta('sidebarOpen', sidebarOpen);
  }

  function showNotice(message: string) {
    notice = message;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => (notice = null), 6000);
  }

  function requestPersistence() {
    if (persistenceRequested || persistence === 'granted') return;
    persistenceRequested = true;
    void ensurePersistentStorage().then((result) => (persistence = result));
  }

  async function exportBackup() {
    if (!store || songs.length === 0) return;
    requestPersistence();
    await flushActive();
    const backup = buildLibraryBackup(songs, activeId || null);
    const date = backup.exportedAt.slice(0, 10);
    downloadFile(
      `spartito-library-${date}.json`,
      serializeLibraryBackup(backup),
      'application/json;charset=utf-8'
    );
    showNotice(
      `Backup downloaded: ${backup.songs.length} song${backup.songs.length === 1 ? '' : 's'}.`
    );
  }

  async function restoreBackup(file: File) {
    let text: string;
    try {
      text = await file.text();
    } catch {
      alert('Could not read the backup file.');
      return;
    }
    const parsed = parseLibraryBackup(text);
    if (!parsed.ok) {
      alert(parsed.message);
      return;
    }
    restoreError = null;
    pendingRestore = { backup: parsed.backup, filename: file.name };
  }

  async function applyRestore(mode: RestoreMode) {
    const pending = pendingRestore;
    if (!store || !pending || restoring) return;
    restoring = true;
    restoreError = null;
    requestPersistence();
    try {
      await flushActive();
      clearTimeout(saveTimer);
      const result = await restoreLibrary(store, songs, activeId, pending.backup, mode);
      songs = result.songs;
      activeId = result.activeId;
      fitTextMax = config.layout.textPtMax;
      const active = songs.find((song) => song.id === result.activeId);
      if (active) {
        source = active.source;
        settings = active.settings;
      }
      pendingRestore = null;
      const skipped = result.skippedCount > 0 ? `, ${result.skippedCount} already present` : '';
      showNotice(
        mode === 'replace'
          ? `Library replaced: ${result.importedCount} songs.`
          : `Backup merged: ${result.importedCount} added${skipped}.`
      );
    } catch (error) {
      console.error('[spartito] library restore failed:', error);
      restoreError = 'Could not restore this backup. Your current library was not changed.';
    } finally {
      restoring = false;
    }
  }

  /**
   * The preview measures the largest text size that still fits. Never raise
   * the stored size automatically: shorten the song and the user can grow it
   * by hand. If the current size no longer fits, pull it down to the ceiling.
   */
  function handleFitLimit(maxTextPt: number) {
    if (!Number.isFinite(maxTextPt)) return;
    const limit = Math.min(config.layout.textPtMax, Math.max(config.layout.textPtMin, maxTextPt));
    fitTextMax = limit;
    if (settings.textPt > limit) {
      settings = sanitizeSettings({ ...settings, textPt: limit });
    }
  }

  function handleFitStatus(status: FitStatus) {
    fitStatus = status;
  }

  function importAsSong(text: string, importedSettings?: Partial<SongSettings>) {
    if (ephemeral || !store) {
      fitTextMax = config.layout.textPtMax;
      source = text;
      if (importedSettings) settings = sanitizeSettings({ ...settings, ...importedSettings });
      return;
    }
    addSong({ source: text, settings: importedSettings });
  }

  function openSongbook() {
    // Include the latest editor changes even before the autosave debounce.
    void flushActive();
    songbookOpen = true;
  }

  /** The dialog hands over the pick: render the book, then print it. */
  function exportSongbook(draft: SongbookDraft) {
    songbookOpen = false;
    songbookDraft = draft;
  }

  function printSongbook() {
    window.print();
  }

  function requestPrint() {
    if (fitStatus === 'overflow') {
      printGuard = { kind: 'song', titles: [] };
      return;
    }
    window.print();
  }

  function requestSongbookPrint(titles: string[]) {
    if (titles.length > 0) {
      printGuard = { kind: 'songbook', titles };
      return;
    }
    printSongbook();
  }

  async function confirmPrint() {
    printGuard = null;
    // Let Svelte remove the guard before Chrome snapshots the page.
    await tick();
    window.print();
  }

  function cancelPrint() {
    const guard = printGuard;
    printGuard = null;
    if (guard?.kind === 'songbook') closeSongbookPrint();
  }

  function closeSongbookPrint() {
    songbookDraft = null;
  }

  function bridgeState(): BridgeState {
    return {
      id: activeId,
      title: songTitle(source),
      source,
      settings: { ...settings }
    };
  }

  function bridgeSongs(): BridgeSongSummary[] {
    return orderedSongs.map((song) => ({
      id: song.id,
      title: songTitle(song.source),
      updatedAt: song.updatedAt
    }));
  }

  function bridgeUpdateSong(patch: BridgeSongPatch): BridgeState {
    if (patch.source !== undefined) source = patch.source;
    if (patch.settings) settings = sanitizeSettings({ ...settings, ...patch.settings });
    return bridgeState();
  }

  function bridgeOpenSong(id: string): BridgeState {
    if (!songs.some((song) => song.id === id)) throw new Error(`Song not found: ${id}`);
    if (id !== activeId) selectSong(id);
    return bridgeState();
  }

  let bridgeStatus = $state<BridgeStatus>('disconnected');
  const bridge = createBridge({
    getState: bridgeState,
    updateSong: bridgeUpdateSong,
    listSongs: bridgeSongs,
    openSong: bridgeOpenSong
  });
  bridge.onStatus((next) => (bridgeStatus = next));

  function toggleBridge() {
    if (bridgeStatus === 'connected') bridge.disconnect();
    else bridge.connect();
  }

  function isEditing(target: EventTarget | null): boolean {
    const el = target as HTMLElement | null;
    if (!el) return false;
    return (
      el.tagName === 'INPUT' ||
      el.tagName === 'TEXTAREA' ||
      el.tagName === 'SELECT' ||
      el.isContentEditable
    );
  }

  function onKeydown(event: KeyboardEvent) {
    if (event.ctrlKey || event.metaKey || event.altKey || isEditing(event.target)) return;
    if (document.querySelector('.modal-backdrop')) return;
    if (event.key === '+' || event.key === '=') {
      settings = withTranspose(settings, 1);
    } else if (event.key === '-' || event.key === '_') {
      settings = withTranspose(settings, -1);
    } else {
      return;
    }
    event.preventDefault();
  }

  const DEFAULT_EDITOR_PCT = 32;
  const MIN_EDITOR_PX = 200;
  const MIN_PREVIEW_PX = 280;

  let editorPct = $state(DEFAULT_EDITOR_PCT);
  let workspaceEl = $state<HTMLElement | null>(null);
  let dragging = $state(false);

  function clampPct(pct: number, width: number): number {
    const min = (MIN_EDITOR_PX / width) * 100;
    const max = 100 - (MIN_PREVIEW_PX / width) * 100;
    return Math.min(max, Math.max(min, pct));
  }

  function setSplitFromX(clientX: number) {
    const el = workspaceEl;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0) return;
    editorPct = clampPct(((clientX - rect.left) / rect.width) * 100, rect.width);
  }

  function startDrag(event: PointerEvent) {
    dragging = true;
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    event.preventDefault();
  }

  function moveDrag(event: PointerEvent) {
    if (!dragging) return;
    setSplitFromX(event.clientX);
  }

  function endDrag(event: PointerEvent) {
    if (!dragging) return;
    dragging = false;
    (event.currentTarget as HTMLElement).releasePointerCapture(event.pointerId);
  }

  function resetSplit() {
    editorPct = DEFAULT_EDITOR_PCT;
  }

  function onSplitKeydown(event: KeyboardEvent) {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home') return;
    event.preventDefault();
    if (event.key === 'Home') {
      resetSplit();
      return;
    }
    const rect = workspaceEl?.getBoundingClientRect();
    if (!rect || rect.width === 0) return;
    editorPct = clampPct(editorPct + (event.key === 'ArrowLeft' ? -2 : 2), rect.width);
  }

  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  $effect(() => {
    const currentSource = source;
    const currentSettings = { ...settings };
    const currentId = activeId;
    document.title = doc.title ? doc.title : 'Spartito';
    if (ephemeral || !ready || !store || !currentId) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      void saveSong(currentId, currentSource, currentSettings);
    }, config.storage.autosaveDebounceMs);
  });

  $effect(() => {
    bridge.sendState(bridgeState());
  });
</script>

<svelte:window onkeydown={onKeydown} />

<div class="app">
  <header class="app-header">
    <img class="app-logo" src="favicon.svg" alt="" width="18" height="18" />
    <span class="app-name">Spartito</span>
  </header>
  {#if libraryError}
    <div class="app-notice" role="alert">
      Library unavailable. Songs won't be saved. Check browser storage permissions.
    </div>
  {/if}
  {#if notice}
    <div class="app-notice success" role="status">{notice}</div>
  {/if}
  {#if ready}
    <Toolbar
      {doc}
      bind:source
      bind:settings
      {bridgeStatus}
      onToggleBridge={toggleBridge}
      onPrint={requestPrint}
      onImportSong={importAsSong}
      onSongbook={songs.length > 0 ? openSongbook : undefined}
      maxTextPt={fitTextMax}
    />
    <div class="app-body">
      {#if !ephemeral}
        <Sidebar
          songs={listItems}
          open={sidebarOpen}
          {persistence}
          canExportBackup={store !== null && songs.length > 0}
          canRestoreBackup={store !== null}
          onToggle={toggleSidebar}
          onSelect={selectSong}
          onNew={() => addSong()}
          onRename={rename}
          onDuplicate={duplicate}
          onDelete={remove}
          onExportBackup={exportBackup}
          onRestoreBackup={restoreBackup}
        />
      {/if}
      <main
        class="app-workspace"
        class:dragging
        bind:this={workspaceEl}
        style={`--editor-pct: ${editorPct}%`}
      >
        <EditorPane bind:source />
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
        <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
        <div
          class="splitter"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize editor and preview"
          tabindex="0"
          onpointerdown={startDrag}
          onpointermove={moveDrag}
          onpointerup={endDrag}
          onpointercancel={endDrag}
          ondblclick={resetSplit}
          onkeydown={onSplitKeydown}
        ></div>
        <PreviewPane
          doc={display.doc}
          capo={display.capo}
          {settings}
          onLimit={handleFitLimit}
          onStatus={handleFitStatus}
        />
      </main>
    </div>
  {:else}
    <div class="app-loading">Loading library…</div>
  {/if}
</div>

{#if songbookOpen}
  <SongbookDialog
    songs={listItems}
    onExport={exportSongbook}
    onClose={() => (songbookOpen = false)}
  />
{/if}
{#key songbookDraft}
  {#if songbookDraft}
    <SongbookPrint
      draft={songbookDraft}
      pages={bookPages}
      onReady={printSongbook}
      onOverflow={requestSongbookPrint}
      onDone={closeSongbookPrint}
    />
  {/if}
{/key}

{#if printGuard}
  <PrintGuardDialog
    title={printGuard.kind === 'song'
      ? "This song won't fit on one page"
      : "Some pages won't fit on one page"}
    message={printGuard.kind === 'song'
      ? 'Printing will cut off the remaining lines. Shorten the song, reduce the text size, or change columns/margins.'
      : 'These pages will be cut off. Shorten the songs, reduce the cover list, or change the layout before exporting:'}
    details={printGuard.titles}
    onCancel={cancelPrint}
    onConfirm={confirmPrint}
  />
{/if}

{#if pendingRestore}
  <LibraryRestoreDialog
    filename={pendingRestore.filename}
    songCount={pendingRestore.backup.songs.length}
    exportedAt={pendingRestore.backup.exportedAt}
    busy={restoring}
    error={restoreError}
    onMerge={() => applyRestore('merge')}
    onReplace={() => applyRestore('replace')}
    onClose={() => {
      if (restoring) return;
      pendingRestore = null;
      restoreError = null;
    }}
  />
{/if}
