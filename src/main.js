import { createEventBus } from './core/eventBus.js';
import { Viewport } from './core/viewport.js?v=17';
import { BoardState } from './core/state.js?v=17';
import { HistoryManager } from './core/history.js?v=27';
import { createBoardActions } from './core/actions.js?v=19';
import {
  THEME_LABELS,
  nextTheme,
  normalizeTheme,
  resolveSurface,
} from './model/palette.js?v=14';
import {
  MAX_PAGES,
  clampNotebookWheelPan,
  isNotebookLayout,
  nextPattern,
} from './model/notebook.js?v=17';
import { CanvasRenderer } from './renderer/canvasRenderer.js?v=19';
import { LatexOverlay } from './renderer/latexOverlay.js?v=19';
import { CursorOverlay } from './renderer/cursorOverlay.js';
import { ToolRegistry } from './tools/toolRegistry.js?v=29';
import { createPenTool } from './tools/penTool.js';
import { createMathInkTool } from './tools/mathInkTool.js?v=30';
import { createEraserTool } from './tools/eraserTool.js?v=17';
import { createLatexTool } from './tools/latexTool.js';
import { createSelectTool } from './tools/selectTool.js?v=27';
import { createPanTool } from './tools/panTool.js';
import { MqttRelayTransport } from './sync/mqttRelayTransport.js';
import { BroadcastTransport } from './sync/broadcastTransport.js';
import { CompositeTransport } from './sync/compositeTransport.js';
import { SyncEngine } from './sync/syncEngine.js?v=19';
import {
  hasSavedTheme,
  loadTheme,
  saveTheme,
  loadDefaultPattern,
  saveDefaultPattern,
  loadDefaultLayout,
  saveDefaultLayout,
  loadDefaultOrientation,
  saveDefaultOrientation,
  loadMathInkAutoCommit,
  saveMathInkAutoCommit,
  loadMathInkModel,
  saveMathInkModel,
  loadCompactToolbar,
  saveCompactToolbar,
  loadRoomSnapshot,
  saveRoomSnapshot,
  exportBoardJson,
  importBoardJson,
} from './sync/storage.js?v=25';
import { getInkModel } from './ink/models.js?v=1';
import { exportBoardLatex, generateLatexDocument } from './export/latexExport.js?v=19';
import { exportBoardPdf } from './export/pdfExport.js?v=19';
import { ToolbarUI } from './ui/toolbar.js?v=24';
import { RoomBarUI, generateRoomId, getRoomIdFromHash } from './ui/roomBar.js?v=27';
import { PageBarUI } from './ui/pageBar.js?v=17';
import { LatexEditorUI } from './ui/latexEditor.js?v=28';
import { showToast } from './ui/toast.js';

const PATTERN_LABELS = {
  blank: 'Blank',
  dotted: 'Dotted',
  lines: 'Lined',
};

async function bootstrap() {
  const stageEl = /** @type {HTMLElement} */ (document.getElementById('board-stage'));
  const canvasEl = /** @type {HTMLCanvasElement} */ (document.getElementById('board-canvas'));
  const latexLayerEl = /** @type {HTMLElement} */ (document.getElementById('latex-layer'));
  const cursorLayerEl = /** @type {HTMLElement} */ (document.getElementById('cursor-layer'));
  const pageOverlayLayerEl = /** @type {HTMLElement} */ (document.getElementById('page-overlay-layer'));
  const roomBarEl = /** @type {HTMLElement} */ (document.getElementById('room-bar'));
  const pageBarEl = /** @type {HTMLElement} */ (document.getElementById('page-bar'));
  const toolbarEl = /** @type {HTMLElement} */ (document.getElementById('toolbar'));
  const stylePopoverEl = /** @type {HTMLElement | null} */ (document.getElementById('style-popover'));
  const selectionBarEl = /** @type {HTMLElement} */ (document.getElementById('selection-bar'));
  const latexEditorEl = /** @type {HTMLElement} */ (document.getElementById('latex-editor-root'));
  const mathInkStripEl = /** @type {HTMLElement} */ (document.getElementById('math-ink-strip'));
  const modalRootEl = /** @type {HTMLElement} */ (document.getElementById('modal-root'));
  const printRootEl = /** @type {HTMLElement} */ (document.getElementById('print-root'));

  // 1. Core services & centered viewport
  const bus = createEventBus();
  const viewport = new Viewport(bus);
  viewport.setStageSize(stageEl.clientWidth || window.innerWidth, stageEl.clientHeight || window.innerHeight, true);
  new ResizeObserver(() => {
    viewport.setStageSize(stageEl.clientWidth, stageEl.clientHeight, false);
  }).observe(stageEl);

  const state = new BoardState(bus);
  let theme = loadTheme();
  let compactToolbar = loadCompactToolbar();
  let katexLib = null;
  let currentRoomId = '';
  let userMovedCameraInRoom = false;
  let lastKnownLayout = state.getConfig().layout;
  let tools = null;
  let toolbar = null;
  let roomBar = null;
  let pageBar = null;

  function syncMetaThemeColor() {
    const surface = resolveSurface(theme);
    const isNb = isNotebookLayout(state.getConfig().layout);
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute('content', isNb ? surface.deskBg : surface.paperBg);
    }
  }

  function applyTheme(next, { persist = true } = {}) {
    theme = normalizeTheme(next);
    document.documentElement.dataset.theme = theme;
    syncMetaThemeColor();
    if (persist) saveTheme(theme);
    bus.emit('theme:change', { theme });
  }

  function syncLayoutAttribute() {
    const cfg = state.getConfig();
    document.documentElement.dataset.layout = isNotebookLayout(cfg.layout) ? 'notebook' : 'infinite';
    syncMetaThemeColor();
  }

  function applyCompactToolbar(next, { persist = true } = {}) {
    compactToolbar = Boolean(next);
    document.documentElement.dataset.compactToolbar = compactToolbar ? '1' : '0';
    if (persist) saveCompactToolbar(compactToolbar);
    if (!compactToolbar) toolbar?.closePopover();
  }

  applyTheme(theme, { persist: false });
  applyCompactToolbar(compactToolbar, { persist: false });
  syncLayoutAttribute();

  // Follow live OS dark/light switches until the user explicitly chooses a surface
  if (typeof window.matchMedia === 'function') {
    const darkMq = window.matchMedia('(prefers-color-scheme: dark)');
    const onSystemThemeChange = (e) => {
      if (!hasSavedTheme()) {
        applyTheme(e.matches ? 'blackboard' : 'whiteboard', { persist: false });
      }
    };
    if (typeof darkMq.addEventListener === 'function') {
      darkMq.addEventListener('change', onSystemThemeChange);
    } else if (typeof darkMq.addListener === 'function') {
      darkMq.addListener(onSystemThemeChange);
    }
  }

  // 2. Sync & transport layer (E2EE MQTT-over-WSS relay + local BroadcastChannel)
  const transport = new CompositeTransport([
    new MqttRelayTransport(),
    new BroadcastTransport(),
  ]);
  const syncEngine = new SyncEngine({ transport, state, bus });
  const getClientId = () => syncEngine.clientId;
  const history = new HistoryManager(state, getClientId, bus);

  // 3. Renderers & reusable board actions
  const getSelectedId = () => (tools ? tools.selectedId : null);
  const setSelectedId = (id) => tools?.setSelectedId(id);

  const canvasRenderer = new CanvasRenderer(canvasEl, {
    state,
    viewport,
    getTheme: () => theme,
    getConfig: () => state.getConfig(),
    getSelectedId,
  });

  const latexOverlay = new LatexOverlay(latexLayerEl, {
    state,
    viewport,
    getTheme: () => theme,
    getSelectedId,
    getKatex: () => katexLib,
  });

  const cursorOverlay = new CursorOverlay(cursorLayerEl, viewport);

  const actions = createBoardActions({
    state,
    history,
    viewport,
    getClientId,
    getSelectedId,
    setSelectedId,
    getLatexBounds: (id) => latexOverlay.getLatexNodeWorldBounds(id),
  });

  function resetOrFitView() {
    const cfg = state.getConfig();
    if (isNotebookLayout(cfg.layout)) {
      actions.focusPage(pageBar ? pageBar.getCurrentPageIndex() : 0);
    } else {
      viewport.reset();
    }
  }

  function selectLayout(layout) {
    const prev = state.getConfig().layout;
    actions.setLayout(layout);
    saveDefaultLayout(layout);
    if (prev !== layout) {
      if (isNotebookLayout(layout)) {
        actions.focusPage(0);
        showToast(`${layout.toUpperCase()} Notebook · Scroll to move, Ctrl+Scroll to zoom`);
      } else {
        showToast('Infinite Canvas mode');
      }
    }
  }

  function selectOrientation(orientation) {
    const prevCfg = state.getConfig();
    // Capture active page BEFORE updating orientation (stride changes synchronously on config:change)
    const activePage = pageBar ? pageBar.getCurrentPageIndex() : 0;
    actions.setOrientation(orientation);
    saveDefaultOrientation(orientation);
    if (prevCfg.orientation !== orientation && isNotebookLayout(prevCfg.layout)) {
      actions.focusPage(activePage);
      showToast(`${prevCfg.layout.toUpperCase()} ${orientation === 'landscape' ? 'Landscape' : 'Portrait'}`);
    }
  }

  function selectPattern(pattern) {
    actions.setPattern(pattern);
    saveDefaultPattern(pattern);
  }

  function addNotebookPage() {
    const res = actions.addPage();
    if (!res) {
      showToast(`Maximum ${MAX_PAGES} pages reached`);
      return;
    }
    showToast(`Added Page ${res.addedIndex + 1}`);
  }

  function removeLastNotebookPage() {
    const cfg = state.getConfig();
    if (!isNotebookLayout(cfg.layout) || cfg.pageCount <= 1) return;
    const itemCount = actions.getLastPageItemCount();
    let clearItems = false;
    if (itemCount > 0) {
      const ok = confirm(
        `Page ${cfg.pageCount} has ${itemCount} item${itemCount === 1 ? '' : 's'}. Remove Page ${cfg.pageCount} and clear its items? (Undo restores the cleared items.)`
      );
      if (!ok) return;
      clearItems = true;
    }
    const nextCfg = actions.removeLastPage({ clearItems });
    if (!nextCfg) return;
    userMovedCameraInRoom = true;
    actions.focusPage(Math.min(pageBar ? pageBar.getCurrentPageIndex() : 0, nextCfg.pageCount - 1), {
      preserveScale: true,
    });
    showToast(`Removed Page ${nextCfg.pageCount + 1}`);
  }

  // 4. Floating LaTeX editor
  const latexEditor = new LatexEditorUI(latexEditorEl, {
    viewport,
    getTheme: () => theme,
    getKatex: () => katexLib,
    onCommit: (payload) => actions.commitLatex(payload),
    onDelete: (id) => actions.deleteItem(id),
  });

  function openExistingLatex(id) {
    const item = state.get(id);
    if (!item || item.deleted || item.type !== 'latex') return;
    latexEditor.open({
      id: item.id,
      wx: item.x,
      wy: item.y,
      content: item.content,
      mode: item.mode || 'math',
      color: item.color || 'ink',
    });
  }

  // 5. Tools
  tools = new ToolRegistry(stageEl, {
    bus,
    viewport,
    history,
    isModalOrEditorOpen: () => latexEditor.isOpen() || Boolean(roomBar?.isModalOpen()),
    hitTestLatex: (wx, wy) => latexOverlay.hitTestLatex(wx, wy, 0),
    isNearSelectedHandle: (wx, wy) => {
      const selId = tools?.selectedId;
      return selId ? Boolean(latexOverlay.getSelectedHandleHit(selId, wx, wy, viewport.scale)) : false;
    },
    onOpenLatexNode: openExistingLatex,
    onToggleTheme: () => {
      const next = nextTheme(theme);
      applyTheme(next);
      showToast(`Surface: ${THEME_LABELS[next]}`);
    },
    onCyclePattern: () => {
      const next = nextPattern(state.getConfig().pattern);
      selectPattern(next);
      showToast(`Pattern: ${PATTERN_LABELS[next]}`);
    },
    onResetView: resetOrFitView,
    onPrevPage: () => {
      if (!isNotebookLayout(state.getConfig().layout)) return;
      const cur = pageBar ? pageBar.getCurrentPageIndex() : 0;
      if (cur > 0) {
        userMovedCameraInRoom = true;
        actions.jumpToPage(cur - 1);
      }
    },
    onNextPage: () => {
      const cfg = state.getConfig();
      if (!isNotebookLayout(cfg.layout)) return;
      const cur = pageBar ? pageBar.getCurrentPageIndex() : 0;
      if (cur < cfg.pageCount - 1) {
        userMovedCameraInRoom = true;
        actions.jumpToPage(cur + 1);
      }
    },
    onClosePopovers: () => {
      const a = Boolean(roomBar?.closePopovers());
      const b = Boolean(pageBar?.closePopover());
      const c = Boolean(toolbar?.closePopover());
      return a || b || c;
    },
    onOpenShortcuts: () => {
      roomBar?.closePopovers();
      pageBar?.closePopover();
      toolbar?.closePopover();
      roomBar?.openShortcutsModal();
    },
    getNotebookScrollDelta: (dx, dy) => {
      const cfg = state.getConfig();
      if (!isNotebookLayout(cfg.layout)) return null;
      return clampNotebookWheelPan({
        layout: cfg.layout,
        orientation: cfg.orientation,
        pageCount: cfg.pageCount,
        vpX: viewport.x,
        vpY: viewport.y,
        scale: viewport.scale,
        stageWidth: viewport.stageWidth,
        stageHeight: viewport.stageHeight,
        dx,
        dy,
      });
    },
    onDeleteSelected: () => actions.deleteSelected(),
    onCursorMove: (wx, wy) => syncEngine.sendCursor(wx, wy),
  });

  tools.register(
    createPenTool({
      state,
      history,
      renderer: canvasRenderer,
      getClientId,
      getColor: () => tools.activeColor,
      getSize: () => tools.activeSize,
      getScale: () => viewport.scale,
      onDraftStroke: (stroke) => syncEngine.sendDraftStroke(stroke),
    })
  );
  const mathInkTool = createMathInkTool({
    bus,
    state,
    stageEl,
    stripRootEl: mathInkStripEl,
    viewport,
    renderer: canvasRenderer,
    latexOverlay,
    getTheme: () => theme,
    getColor: () => tools.activeColor,
    getSize: () => tools.activeSize,
    getKatex: () => katexLib,
    getClientId,
    modelId: loadMathInkModel(),
    onResetView: resetOrFitView,
    autoCommit: loadMathInkAutoCommit(),
    onAutoCommitChange: (enabled) => saveMathInkAutoCommit(enabled),
    onUndoBoard: () => history.undo(),
    onCommitMove: (before, after) => history.push([before], [after], { positionOnly: true }),
    onCommitLatex: (payload) => actions.commitLatex(payload),
    onOpenLatexEditor: (payload, onSave) => latexEditor.open(payload, onSave),
    onLatexDraft: (draft) => syncEngine.sendLatexDraft(draft),
    onToast: (msg) => showToast(msg),
  });
  tools.register(mathInkTool);
  tools.register(createEraserTool({ state, history, latexOverlay, getClientId, getScale: () => viewport.scale }));
  tools.register(
    createLatexTool({
      onOpenNew: (wx, wy) =>
        latexEditor.open({ id: null, wx, wy, content: '', mode: 'math', color: tools.activeColor }),
      onOpenExisting: openExistingLatex,
    })
  );
  tools.register(
    createSelectTool({
      state,
      history,
      latexOverlay,
      getClientId,
      getScale: () => viewport.scale,
      getSelectedId,
      setSelectedId,
    })
  );
  tools.register(createPanTool({ viewport, stageEl }));
  tools.setActiveTool('pen');

  // Track manual camera interaction so remote notebook sync doesn't jolt a panned user
  stageEl.addEventListener('pointerdown', () => {
    userMovedCameraInRoom = true;
  });
  stageEl.addEventListener('wheel', () => {
    userMovedCameraInRoom = true;
  });

  // 6. Toolbar, Page Bar & Room Bar UI
  toolbar = new ToolbarUI(toolbarEl, selectionBarEl, stylePopoverEl, {
    bus,
    tools,
    history,
    viewport,
    state,
    getTheme: () => theme,
    getConfig: () => state.getConfig(),
    onToggleTheme: () => {
      const next = nextTheme(theme);
      applyTheme(next);
      showToast(`Surface: ${THEME_LABELS[next]}`);
    },
    onResetView: resetOrFitView,
    onOpenPopover: () => {
      roomBar?.closePopovers();
      pageBar?.closePopover();
    },
    onEditSelected: () => {
      if (tools.selectedId) openExistingLatex(tools.selectedId);
    },
    onDuplicateSelected: () => actions.duplicateSelected(),
    onDeleteSelected: () => actions.deleteSelected(),
    onRecolorSelected: (color) => actions.recolorSelected(color),
  });

  pageBar = new PageBarUI(pageBarEl, pageOverlayLayerEl, {
    bus,
    viewport,
    getConfig: () => state.getConfig(),
    onSelectPage: (idx) => {
      userMovedCameraInRoom = true;
      actions.jumpToPage(idx);
    },
    onAddPage: addNotebookPage,
    onRemoveLastPage: removeLastNotebookPage,
    onFitPage: resetOrFitView,
  });

  let saveTimer = null;
  function flushSave() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    if (currentRoomId) {
      saveRoomSnapshot(currentRoomId, state);
    }
  }

  function scheduleSave() {
    if (!currentRoomId) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      saveRoomSnapshot(currentRoomId, state);
    }, 350);
  }

  window.addEventListener('pagehide', flushSave);

  async function enterRoom(roomId, updateHash = true) {
    if (!roomId || roomId === currentRoomId) return;
    flushSave();
    latexEditor.close();
    mathInkTool.resetForRoom();
    roomBar?.closePopovers();
    roomBar?.closeModal();
    pageBar?.closePopover();
    toolbar?.closePopover();
    tools.setSelectedId(null);
    cursorOverlay.clear();
    canvasRenderer.clearRemoteDrafts();
    latexOverlay.clearRemoteDrafts();
    history.clear();
    userMovedCameraInRoom = false;

    currentRoomId = roomId;
    if (updateHash) {
      const targetHash = `#room=${encodeURIComponent(roomId)}`;
      if (window.location.hash !== targetHash) {
        window.history.replaceState(null, '', targetHash);
      }
    }

    const snap = loadRoomSnapshot(roomId);
    state.resetForRoom(snap.items, snap.config, {
      pattern: loadDefaultPattern(),
      layout: loadDefaultLayout(),
      orientation: loadDefaultOrientation(),
    });
    lastKnownLayout = state.getConfig().layout;
    if (isNotebookLayout(lastKnownLayout)) {
      actions.focusPage(0);
    } else {
      viewport.reset();
    }

    bus.emit('room:change', { roomId });
    await syncEngine.joinRoom(roomId);
  }

  roomBar = new RoomBarUI(roomBarEl, modalRootEl, {
    bus,
    getRoomId: () => currentRoomId,
    getTheme: () => theme,
    getConfig: () => state.getConfig(),
    onToggleTheme: () => {
      const next = nextTheme(theme);
      applyTheme(next);
      showToast(`Surface: ${THEME_LABELS[next]}`);
    },
    onSelectTheme: (next) => applyTheme(next),
    onSelectPattern: (pattern) => selectPattern(pattern),
    onSelectLayout: (layout) => selectLayout(layout),
    onSelectOrientation: (orientation) => selectOrientation(orientation),
    getCompactToolbar: () => compactToolbar,
    onToggleCompactToolbar: () => {
      applyCompactToolbar(!compactToolbar);
      showToast(compactToolbar ? 'Compact toolbar ON' : 'Full toolbar');
    },
    onFitView: resetOrFitView,
    onSwitchRoom: (roomId) => {
      enterRoom(roomId, true);
      showToast(`Joined #${roomId}`);
    },
    onExportPdf: async () => {
      tools.setSelectedId(null);
      try {
        const res = await exportBoardPdf({
          printRoot: printRootEl,
          roomId: currentRoomId,
          items: state.getAllActive(),
          config: state.getConfig(),
          theme,
          katex: katexLib,
          getLatexBounds: (id) => latexOverlay.getLatexNodeWorldBounds(id),
        });
        if (res.offPageCount > 0) {
          showToast(
            `Print dialog ready (${res.pageCount} page${res.pageCount === 1 ? '' : 's'}; ${res.offPageCount} off-page item${res.offPageCount === 1 ? '' : 's'} omitted)`
          );
        }
      } catch (err) {
        console.warn('[nanoboard] PDF export failed:', err);
        showToast('Failed to prepare PDF print view');
      }
    },
    onExportLatex: () => {
      try {
        const res = exportBoardLatex({
          roomId: currentRoomId,
          items: state.getAllActive(),
          config: state.getConfig(),
          theme,
          katex: katexLib,
          getLatexBounds: (id) => latexOverlay.getLatexNodeWorldBounds(id),
          getLatexUnscaledWidth: (id) => latexOverlay.getNodeUnscaledWidth(id),
        });
        const suffix = res.offPageCount > 0 ? ` (${res.offPageCount} off-page omitted)` : '';
        showToast(`Exported ${res.pageCount}-page LaTeX (.tex)${suffix}`);
      } catch (err) {
        console.warn('[nanoboard] LaTeX export failed:', err);
        showToast('Failed to export LaTeX');
      }
    },
    onCopyLatex: async () => {
      try {
        const res = generateLatexDocument({
          roomId: currentRoomId,
          items: state.getAllActive(),
          config: state.getConfig(),
          theme,
          katex: katexLib,
          getLatexBounds: (id) => latexOverlay.getLatexNodeWorldBounds(id),
          getLatexUnscaledWidth: (id) => latexOverlay.getNodeUnscaledWidth(id),
        });
        await navigator.clipboard.writeText(res.tex);
        const suffix = res.offPageCount > 0 ? ` (${res.offPageCount} off-page omitted)` : '';
        showToast(`Copied ${res.pageCount}-page LaTeX to clipboard${suffix}`);
      } catch (err) {
        console.warn('[nanoboard] Copy LaTeX failed:', err);
        showToast('Clipboard blocked — use Export LaTeX (.tex) instead');
      }
    },
    onExportJson: () => {
      exportBoardJson(currentRoomId, state);
      showToast('Exported board JSON');
    },
    onImportJson: async (file) => {
      try {
        const hadNoItemsBefore = state.getAllActive().length === 0;
        const { items, config } = await importBoardJson(file);
        const saved = actions.importItems(items);
        if (config) {
          const cur = state.getConfig();
          if (!state.hasExplicitConfig() || hadNoItemsBefore) {
            state.updateConfigLocal(config, getClientId());
            if (isNotebookLayout(config.layout)) actions.focusPage(0);
          } else if (
            isNotebookLayout(cur.layout) &&
            cur.layout === config.layout &&
            config.pageCount > cur.pageCount
          ) {
            state.updateConfigLocal({ pageCount: config.pageCount }, getClientId());
          }
        }
        showToast(
          saved.length
            ? `Imported ${saved.length} item${saved.length === 1 ? '' : 's'}`
            : config
              ? 'Imported notebook layout'
              : 'No items found in file'
        );
      } catch (err) {
        showToast(err?.message || 'Failed to import JSON');
      }
    },
    onClearBoard: () => {
      if (actions.clearBoard() > 0) showToast('Board cleared');
    },
    getInkModelId: () => mathInkTool.getModelId(),
    getInkModelStatus: () => mathInkTool.getModelStatus(),
    onSelectInkModel: (modelId) => {
      saveMathInkModel(modelId);
      const changed = mathInkTool.setModel(modelId);
      if (changed) {
        const entry = getInkModel(modelId);
        const activeNow = tools.activeToolId === 'mathink';
        showToast(
          activeNow
            ? `Switching Math Ink to ${entry.shortLabel}…`
            : `Math Ink set to ${entry.shortLabel} (loads lazily when used)`
        );
      }
    },
  });

  // 7. Reactive wiring across subsystems
  bus.on('viewport:change', () => {
    canvasRenderer.markStaticDirty();
    latexOverlay.syncViewport();
    cursorOverlay.syncViewport();
    mathInkTool.syncViewport();
  });
  bus.on('state:change', ({ source }) => {
    canvasRenderer.markStaticDirty();
    latexOverlay.syncAll(false);
    if (source !== 'storage') scheduleSave();
  });
  bus.on('config:change', ({ source, config }) => {
    const prevLayout = lastKnownLayout;
    lastKnownLayout = config.layout;
    syncLayoutAttribute();
    canvasRenderer.markStaticDirty();
    if (
      source === 'remote' &&
      !isNotebookLayout(prevLayout) &&
      isNotebookLayout(config.layout) &&
      !userMovedCameraInRoom
    ) {
      actions.focusPage(0);
    }
    if (source !== 'storage') scheduleSave();
  });
  bus.on('theme:change', () => {
    canvasRenderer.markStaticDirty();
    latexOverlay.syncStyles();
    mathInkTool.syncStyle();
  });
  bus.on('style:change', () => {
    mathInkTool.syncStyle();
  });
  bus.on('selection:change', () => {
    canvasRenderer.markStaticDirty();
    latexOverlay.syncStyles();
  });
  bus.on('remote:cursor', (info) => cursorOverlay.updateCursor(info));
  bus.on('remote:draft', ({ clientId, stroke }) => canvasRenderer.setRemoteDraft(clientId, stroke));
  bus.on('remote:latexDraft', ({ clientId, draft }) => latexOverlay.setRemoteDraft(clientId, draft));
  bus.on('peer:leave', ({ clientId }) => {
    cursorOverlay.removeCursor(clientId);
    canvasRenderer.setRemoteDraft(clientId, null);
    latexOverlay.setRemoteDraft(clientId, null);
  });

  window.addEventListener('hashchange', () => {
    const hashRoom = getRoomIdFromHash();
    if (hashRoom && hashRoom !== currentRoomId) enterRoom(hashRoom, false);
  });

  // 8. Load KaTeX asynchronously and enter initial room
  import('katex')
    .then((mod) => {
      katexLib = mod.default || mod;
      latexOverlay.syncAll(true);
      mathInkTool.syncStyle();
    })
    .catch((err) => {
      console.warn('[nanoboard] KaTeX failed to load:', err);
      showToast('KaTeX offline — math renders as raw LaTeX');
    });

  await enterRoom(getRoomIdFromHash() || generateRoomId(), true);
}

bootstrap();
