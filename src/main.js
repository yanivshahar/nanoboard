import { createEventBus } from './core/eventBus.js';
import { Viewport } from './core/viewport.js';
import { BoardState } from './core/state.js';
import { HistoryManager } from './core/history.js';
import { createBoardActions } from './core/actions.js?v=7';
import { CanvasRenderer } from './renderer/canvasRenderer.js?v=4';
import { LatexOverlay } from './renderer/latexOverlay.js?v=13';
import { CursorOverlay } from './renderer/cursorOverlay.js';
import { ToolRegistry } from './tools/toolRegistry.js?v=13';
import { createPenTool } from './tools/penTool.js';
import { createMathInkTool } from './tools/mathInkTool.js?v=13';
import { createEraserTool } from './tools/eraserTool.js';
import { createLatexTool } from './tools/latexTool.js';
import { createSelectTool } from './tools/selectTool.js?v=13';
import { createPanTool } from './tools/panTool.js';
import { MqttRelayTransport } from './sync/mqttRelayTransport.js';
import { BroadcastTransport } from './sync/broadcastTransport.js';
import { CompositeTransport } from './sync/compositeTransport.js';
import { SyncEngine } from './sync/syncEngine.js?v=4';
import {
  loadTheme,
  saveTheme,
  loadShowGrid,
  saveShowGrid,
  loadMathInkAutoCommit,
  saveMathInkAutoCommit,
  loadRoomSnapshot,
  saveRoomSnapshot,
  exportBoardJson,
  importBoardJson,
} from './sync/storage.js?v=7';
import { ToolbarUI } from './ui/toolbar.js?v=4';
import { RoomBarUI, generateRoomId, getRoomIdFromHash } from './ui/roomBar.js?v=4';
import { LatexEditorUI } from './ui/latexEditor.js?v=13';
import { showToast } from './ui/toast.js';

async function bootstrap() {
  const stageEl = /** @type {HTMLElement} */ (document.getElementById('board-stage'));
  const canvasEl = /** @type {HTMLCanvasElement} */ (document.getElementById('board-canvas'));
  const latexLayerEl = /** @type {HTMLElement} */ (document.getElementById('latex-layer'));
  const cursorLayerEl = /** @type {HTMLElement} */ (document.getElementById('cursor-layer'));
  const roomBarEl = /** @type {HTMLElement} */ (document.getElementById('room-bar'));
  const toolbarEl = /** @type {HTMLElement} */ (document.getElementById('toolbar'));
  const selectionBarEl = /** @type {HTMLElement} */ (document.getElementById('selection-bar'));
  const latexEditorEl = /** @type {HTMLElement} */ (document.getElementById('latex-editor-root'));
  const mathInkStripEl = /** @type {HTMLElement} */ (document.getElementById('math-ink-strip'));
  const modalRootEl = /** @type {HTMLElement} */ (document.getElementById('modal-root'));

  // 1. Core services & centered viewport
  const bus = createEventBus();
  const viewport = new Viewport(bus);
  viewport.setStageSize(stageEl.clientWidth || window.innerWidth, stageEl.clientHeight || window.innerHeight, true);
  new ResizeObserver(() => {
    viewport.setStageSize(stageEl.clientWidth, stageEl.clientHeight, false);
  }).observe(stageEl);

  const state = new BoardState(bus);
  let theme = loadTheme();
  let showGrid = loadShowGrid();
  let katexLib = null;
  let currentRoomId = '';

  function applyTheme(nextTheme) {
    theme = nextTheme === 'blackboard' ? 'blackboard' : 'whiteboard';
    document.documentElement.dataset.theme = theme;
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute('content', theme === 'blackboard' ? '#14191f' : '#fafaf9');
    }
    saveTheme(theme);
    bus.emit('theme:change', { theme });
  }
  applyTheme(theme);

  // 2. Sync & transport layer (E2EE MQTT-over-WSS relay + local BroadcastChannel)
  const transport = new CompositeTransport([
    new MqttRelayTransport(),
    new BroadcastTransport(),
  ]);
  const syncEngine = new SyncEngine({ transport, state, bus });
  const getClientId = () => syncEngine.clientId;
  const history = new HistoryManager(state, getClientId, bus);

  // 3. Renderers & reusable board actions
  let tools = null;
  const getSelectedId = () => (tools ? tools.selectedId : null);
  const setSelectedId = (id) => tools?.setSelectedId(id);

  const actions = createBoardActions({
    state,
    history,
    viewport,
    getClientId,
    getSelectedId,
    setSelectedId,
  });

  const canvasRenderer = new CanvasRenderer(canvasEl, {
    state,
    viewport,
    getTheme: () => theme,
    getShowGrid: () => showGrid,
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
  let roomBar = null;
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
    onToggleTheme: () => applyTheme(theme === 'whiteboard' ? 'blackboard' : 'whiteboard'),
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
    autoCommit: loadMathInkAutoCommit(),
    onAutoCommitChange: (enabled) => saveMathInkAutoCommit(enabled),
    onUndoBoard: () => history.undo(),
    onPushHistory: (before, after) => history.push(before, after),
    onCommitLatex: (payload) => actions.commitLatex(payload),
    onOpenLatexEditor: (payload) => latexEditor.open(payload),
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

  // 6. Toolbar & Room Bar UI
  new ToolbarUI(toolbarEl, selectionBarEl, {
    bus,
    tools,
    history,
    viewport,
    state,
    getTheme: () => theme,
    onToggleTheme: () => applyTheme(theme === 'whiteboard' ? 'blackboard' : 'whiteboard'),
    onEditSelected: () => {
      if (tools.selectedId) openExistingLatex(tools.selectedId);
    },
    onDuplicateSelected: () => actions.duplicateSelected(),
    onDeleteSelected: () => actions.deleteSelected(),
    onRecolorSelected: (color) => actions.recolorSelected(color),
  });

  let saveTimer = null;
  function scheduleSave() {
    if (!currentRoomId) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => saveRoomSnapshot(currentRoomId, state), 350);
  }

  async function enterRoom(roomId, updateHash = true) {
    if (!roomId || roomId === currentRoomId) return;
    latexEditor.close();
    mathInkTool.resetForRoom();
    tools.setSelectedId(null);
    cursorOverlay.clear();
    canvasRenderer.clearRemoteDrafts();
    latexOverlay.clearRemoteDrafts();
    history.clear();

    currentRoomId = roomId;
    if (updateHash) {
      const targetHash = `#room=${encodeURIComponent(roomId)}`;
      if (window.location.hash !== targetHash) {
        window.history.replaceState(null, '', targetHash);
      }
    }

    state.resetForRoom(loadRoomSnapshot(roomId));
    bus.emit('room:change', { roomId });
    await syncEngine.joinRoom(roomId);
  }

  roomBar = new RoomBarUI(roomBarEl, modalRootEl, {
    bus,
    getRoomId: () => currentRoomId,
    getShowGrid: () => showGrid,
    onSwitchRoom: (roomId) => {
      enterRoom(roomId, true);
      showToast(`Joined #${roomId}`);
    },
    onExportJson: () => {
      exportBoardJson(currentRoomId, state);
      showToast('Exported board JSON');
    },
    onImportJson: async (file) => {
      try {
        const items = await importBoardJson(file);
        const saved = actions.importItems(items);
        showToast(saved.length ? `Imported ${saved.length} item${saved.length === 1 ? '' : 's'}` : 'No items found in file');
      } catch (err) {
        showToast(err?.message || 'Failed to import JSON');
      }
    },
    onToggleGrid: () => {
      showGrid = !showGrid;
      saveShowGrid(showGrid);
      canvasRenderer.markStaticDirty();
    },
    onClearBoard: () => {
      if (actions.clearBoard() > 0) showToast('Board cleared');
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
