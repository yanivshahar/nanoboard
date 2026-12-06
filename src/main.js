import { createEventBus } from './core/eventBus.js';
import { Viewport } from './core/viewport.js';
import { BoardState, cloneItem } from './core/state.js';
import { HistoryManager } from './core/history.js';
import { translateStroke } from './model/geometry.js';
import { CanvasRenderer } from './renderer/canvasRenderer.js';
import { LatexOverlay } from './renderer/latexOverlay.js';
import { CursorOverlay } from './renderer/cursorOverlay.js';
import { ToolRegistry } from './tools/toolRegistry.js';
import { createPenTool } from './tools/penTool.js';
import { createEraserTool } from './tools/eraserTool.js';
import { createLatexTool } from './tools/latexTool.js';
import { createSelectTool } from './tools/selectTool.js';
import { createPanTool } from './tools/panTool.js';
import { MqttRelayTransport } from './sync/mqttRelayTransport.js';
import { BroadcastTransport } from './sync/broadcastTransport.js';
import { CompositeTransport } from './sync/compositeTransport.js';
import { SyncEngine } from './sync/syncEngine.js';
import {
  loadTheme,
  saveTheme,
  loadShowGrid,
  saveShowGrid,
  loadRoomSnapshot,
  saveRoomSnapshot,
  exportBoardJson,
  importBoardJson,
} from './sync/storage.js';
import { ToolbarUI } from './ui/toolbar.js';
import { RoomBarUI, generateRoomId, getRoomIdFromHash } from './ui/roomBar.js';
import { LatexEditorUI } from './ui/latexEditor.js';
import { showToast } from './ui/toast.js';

function makeId(prefix = 'n') {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
}

async function bootstrap() {
  const stageEl = /** @type {HTMLElement} */ (document.getElementById('board-stage'));
  const canvasEl = /** @type {HTMLCanvasElement} */ (document.getElementById('board-canvas'));
  const latexLayerEl = /** @type {HTMLElement} */ (document.getElementById('latex-layer'));
  const cursorLayerEl = /** @type {HTMLElement} */ (document.getElementById('cursor-layer'));
  const roomBarEl = /** @type {HTMLElement} */ (document.getElementById('room-bar'));
  const toolbarEl = /** @type {HTMLElement} */ (document.getElementById('toolbar'));
  const selectionBarEl = /** @type {HTMLElement} */ (document.getElementById('selection-bar'));
  const latexEditorEl = /** @type {HTMLElement} */ (document.getElementById('latex-editor-root'));
  const modalRootEl = /** @type {HTMLElement} */ (document.getElementById('modal-root'));

  // 1. Core services
  const bus = createEventBus();
  const viewport = new Viewport(bus);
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

  // 3. Renderers
  let tools = null;
  const getSelectedId = () => (tools ? tools.selectedId : null);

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
    onCommit({ id, wx, wy, content, mode, color }) {
      if (id) {
        const prev = state.get(id);
        if (!prev) return;
        const before = cloneItem(prev);
        const after = state.upsertLocal(
          { ...prev, content, mode, color, deleted: false },
          getClientId()
        );
        history.push([before], [after]);
      } else {
        const created = state.upsertLocal(
          {
            id: makeId('tex'),
            type: 'latex',
            x: Math.round(wx * 100) / 100,
            y: Math.round(wy * 100) / 100,
            content,
            mode,
            color,
            scale: 1,
            deleted: false,
          },
          getClientId()
        );
        history.push([null], [created]);
      }
    },
    onDelete(id) {
      const prev = state.get(id);
      if (!prev || prev.deleted) return;
      const before = cloneItem(prev);
      const deleted = state.deleteLocal(id, getClientId());
      if (deleted) {
        history.push([before], [deleted]);
      }
      if (tools && tools.selectedId === id) {
        tools.setSelectedId(null);
      }
    },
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

  // 5. Room Bar UI (declared before ToolRegistry so modal state can be queried)
  let roomBar = null;

  function deleteSelectedItem() {
    if (!tools || !tools.selectedId) return;
    const prev = state.get(tools.selectedId);
    if (!prev || prev.deleted) return;
    const before = cloneItem(prev);
    const deleted = state.deleteLocal(prev.id, getClientId());
    if (deleted) {
      history.push([before], [deleted]);
    }
    tools.setSelectedId(null);
  }

  // 6. Pluggable Tool Registry
  tools = new ToolRegistry(stageEl, {
    bus,
    viewport,
    history,
    isModalOrEditorOpen: () => latexEditor.isOpen() || Boolean(roomBar?.isModalOpen()),
    onOpenLatexNode: (id) => openExistingLatex(id),
    onToggleTheme: () => applyTheme(theme === 'whiteboard' ? 'blackboard' : 'whiteboard'),
    onDeleteSelected: deleteSelectedItem,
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

  tools.register(
    createEraserTool({
      state,
      history,
      latexOverlay,
      getClientId,
      getScale: () => viewport.scale,
    })
  );

  tools.register(
    createLatexTool({
      onOpenNew: (wx, wy) => {
        latexEditor.open({
          id: null,
          wx,
          wy,
          content: '',
          mode: 'math',
          color: tools.activeColor,
        });
      },
      onOpenExisting: (id) => openExistingLatex(id),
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
      setSelectedId: (id) => tools.setSelectedId(id),
    })
  );

  tools.register(
    createPanTool({
      viewport,
      stageEl,
    })
  );

  tools.setActiveTool('pen');

  // 7. Toolbar & Selection Bar UI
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
    onDuplicateSelected: () => {
      if (!tools.selectedId) return;
      const src = state.get(tools.selectedId);
      if (!src || src.deleted) return;
      const offset = 24 / viewport.scale;
      let dup;
      if (src.type === 'latex') {
        dup = { ...cloneItem(src), id: makeId('tex'), x: src.x + offset, y: src.y + offset };
      } else {
        dup = { ...cloneItem(src), id: makeId('s'), points: translateStroke(src, offset, offset) };
      }
      const saved = state.upsertLocal(dup, getClientId());
      history.push([null], [saved]);
      tools.setSelectedId(saved.id);
    },
    onDeleteSelected: deleteSelectedItem,
    onRecolorSelected: (color) => {
      if (!tools.selectedId) return;
      const prev = state.get(tools.selectedId);
      if (!prev || prev.deleted || prev.color === color) return;
      const before = cloneItem(prev);
      const after = state.upsertLocal({ ...prev, color }, getClientId());
      history.push([before], [after]);
    },
  });

  // 8. Room switching & persistence
  let saveTimer = null;
  function scheduleSave() {
    if (!currentRoomId) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveRoomSnapshot(currentRoomId, state);
    }, 350);
  }

  async function enterRoom(roomId, updateHash = true) {
    if (!roomId || roomId === currentRoomId) return;
    latexEditor.close();
    tools.setSelectedId(null);
    cursorOverlay.clear();
    canvasRenderer.clearRemoteDrafts();
    history.clear();

    currentRoomId = roomId;
    if (updateHash) {
      const targetHash = `#room=${encodeURIComponent(roomId)}`;
      if (window.location.hash !== targetHash) {
        window.history.replaceState(null, '', targetHash);
      }
    }

    const saved = loadRoomSnapshot(roomId);
    state.resetForRoom(saved);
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
        if (items.length === 0) {
          showToast('No items found in file');
          return;
        }
        const before = items.map((i) => {
          const ex = state.get(i.id);
          return ex ? cloneItem(ex) : null;
        });
        const saved = state.upsertManyLocal(items, getClientId());
        history.push(before, saved);
        showToast(`Imported ${saved.length} item${saved.length === 1 ? '' : 's'}`);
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
      const { before, after } = state.clearLocal(getClientId());
      if (after.length > 0) {
        history.push(before, after);
        tools.setSelectedId(null);
        showToast('Board cleared');
      }
    },
  });

  // 9. Reactive wiring across subsystems
  bus.on('viewport:change', () => {
    canvasRenderer.markStaticDirty();
    latexOverlay.syncViewport();
    cursorOverlay.syncViewport();
  });

  bus.on('state:change', ({ source }) => {
    canvasRenderer.markStaticDirty();
    latexOverlay.syncAll(false);
    if (source !== 'storage') {
      scheduleSave();
    }
  });

  bus.on('theme:change', () => {
    canvasRenderer.markStaticDirty();
    latexOverlay.syncStyles();
  });

  bus.on('selection:change', () => {
    canvasRenderer.markStaticDirty();
    latexOverlay.syncStyles();
  });

  bus.on('remote:cursor', (info) => cursorOverlay.updateCursor(info));
  bus.on('remote:draft', ({ clientId, stroke }) => canvasRenderer.setRemoteDraft(clientId, stroke));
  bus.on('peer:leave', ({ clientId }) => {
    cursorOverlay.removeCursor(clientId);
    canvasRenderer.setRemoteDraft(clientId, null);
  });

  window.addEventListener('hashchange', () => {
    const hashRoom = getRoomIdFromHash();
    if (hashRoom && hashRoom !== currentRoomId) {
      enterRoom(hashRoom, false);
    }
  });

  // 10. Load KaTeX asynchronously so the board is interactive immediately
  import('katex')
    .then((mod) => {
      katexLib = mod.default || mod;
      latexOverlay.syncAll(true);
    })
    .catch((err) => {
      console.warn('[nanoboard] KaTeX failed to load:', err);
      showToast('KaTeX offline — math renders as raw LaTeX');
    });

  // 11. Join initial room from URL hash or create one
  const initialRoom = getRoomIdFromHash() || generateRoomId();
  await enterRoom(initialRoom, true);
}

bootstrap();
