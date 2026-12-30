import { createEventBus } from '../src/core/eventBus.js';
import { Viewport, MIN_SCALE, MAX_SCALE } from '../src/core/viewport.js?v=17';
import { BoardState, shouldAcceptConfig, shouldAcceptItem } from '../src/core/state.js?v=17';
import { HistoryManager } from '../src/core/history.js?v=27';
import { createBoardActions } from '../src/core/actions.js?v=19';
import {
  thinStrokePoints,
  hitTestStroke,
  translateStroke,
} from '../src/model/geometry.js';
import { escapeHtml, renderLatexContent, tokenizeMixedLatex } from '../src/model/latex.js?v=19';
import {
  nextTheme,
  normalizeTheme,
  resolveColor,
  resolveStrokeWidth,
  resolveSurface,
} from '../src/model/palette.js?v=14';
import {
  MAX_PAGES,
  PAGE_SPECS,
  clampNotebookWheelPan,
  getAllPageRects,
  getNearestPageIndex,
  getPageIndexAtPoint,
  getPageRect,
  getPageSpec,
  getVisiblePageIndices,
  isValidBoardConfig,
  pageMmToWorld,
  sanitizeBoardConfig,
  worldToPageMm,
} from '../src/model/notebook.js?v=17';
import {
  escapeLatexText,
  generateLatexDocument,
  sanitizeMathForLatex,
  stripLatexComments,
} from '../src/export/latexExport.js?v=19';
import { exportBoardPdf } from '../src/export/pdfExport.js?v=19';
import {
  encodeRemainingLength,
  buildPublishPacket,
  MqttPacketParser,
} from '../src/sync/mqttCodec.js';
import { deriveRoomCrypto, encryptPayload, decryptPayload } from '../src/sync/crypto.js';
import {
  getSystemTheme,
  hasSavedTheme,
  loadCompactToolbar,
  loadDefaultLayout,
  loadDefaultOrientation,
  loadDefaultPattern,
  loadTheme,
  saveCompactToolbar,
  saveDefaultLayout,
  saveDefaultOrientation,
  saveDefaultPattern,
  saveTheme,
} from '../src/sync/storage.js?v=24';

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'Assertion failed');
}

function assertClose(a, b, eps = 1e-6, msg = '') {
  if (Math.abs(a - b) > eps) {
    throw new Error(`${msg} Expected ${a} ≈ ${b}`);
  }
}

/**
 * Pure-ESM unit test runner for nanoboard core logic.
 * Runnable in browser (`tests/test.html`) or Node ESM.
 */
export async function runTests() {
  const results = [];

  async function test(name, fn) {
    try {
      await fn();
      results.push({ name, pass: true });
    } catch (err) {
      results.push({ name, pass: false, error: err?.message || String(err) });
    }
  }

  await test('EventBus subscribes, emits, and unsubscribes', () => {
    const bus = createEventBus();
    let count = 0;
    const unsub = bus.on('ping', (v) => {
      count += v;
    });
    bus.emit('ping', 2);
    bus.emit('ping', 3);
    unsub();
    bus.emit('ping', 10);
    assert(count === 5, `Expected 5, got ${count}`);
  });

  await test('Viewport screenToWorld / worldToScreen roundtrip & focal zoom', () => {
    const vp = new Viewport();
    vp.panBy(120, -45);
    vp.zoomAt(2.5, 300, 200);
    const w = vp.screenToWorld(410, 190);
    const s = vp.worldToScreen(w.x, w.y);
    assertClose(s.x, 410, 1e-5, 'roundtrip x');
    assertClose(s.y, 190, 1e-5, 'roundtrip y');

    // Focal point (300, 200) must map to same world point before and after zoom
    const before = vp.screenToWorld(300, 200);
    vp.zoomAt(0.6, 300, 200);
    const after = vp.screenToWorld(300, 200);
    assertClose(before.x, after.x, 1e-5, 'focal x');
    assertClose(before.y, after.y, 1e-5, 'focal y');

    // Clamping
    vp.zoomAt(1000, 0, 0);
    assert(vp.scale === MAX_SCALE, 'max scale clamp');
    vp.zoomAt(0.0001, 0, 0);
    assert(vp.scale === MIN_SCALE, 'min scale clamp');
  });

  await test('BoardState LWW conflict resolution & deterministic tie-breaking', () => {
    const state = new BoardState();
    const base = {
      id: 'item-1',
      type: 'latex',
      x: 10,
      y: 20,
      content: 'x^2',
      mode: 'math',
      color: 'ink',
      scale: 1,
      deleted: false,
      updatedAt: 1000,
      updatedBy: 'client-a',
    };

    assert(shouldAcceptItem(undefined, base), 'accept new');
    state.applyRemoteItems([base]);
    assert(state.get('item-1').content === 'x^2', 'stored initial');

    // Older timestamp rejected
    state.applyRemoteItems([{ ...base, content: 'stale', updatedAt: 900, updatedBy: 'client-z' }]);
    assert(state.get('item-1').content === 'x^2', 'older rejected');

    // Same timestamp, higher clientId wins deterministically
    state.applyRemoteItems([{ ...base, content: 'tie-win', updatedAt: 1000, updatedBy: 'client-b' }]);
    assert(state.get('item-1').content === 'tie-win', 'tie-breaker higher clientId wins');

    // Same timestamp, lower clientId rejected
    state.applyRemoteItems([{ ...base, content: 'tie-lose', updatedAt: 1000, updatedBy: 'client-a' }]);
    assert(state.get('item-1').content === 'tie-win', 'tie-breaker lower clientId rejected');

    // Newer timestamp wins
    state.applyRemoteItems([{ ...base, content: 'newer', updatedAt: 1005, updatedBy: 'client-a' }]);
    assert(state.get('item-1').content === 'newer', 'newer timestamp wins');
  });

  await test('Undo and redo of a move preserve edits during and after dragging', () => {
    const state = new BoardState();
    const history = new HistoryManager(state, () => 'me');
    const start = state.upsertLocal({ id: 'eq', type: 'latex', x: 1, y: 2, content: 'x', color: 'ink' }, 'me');
    const end = state.upsertLocal({ ...start, x: 11, y: 12, content: 'x+5' }, 'me');
    history.push([start], [end], { positionOnly: true });
    state.applyRemoteItems([{ ...end, color: 'red', scale: 2, updatedBy: 'peer', updatedAt: end.updatedAt + 1 }]);
    history.undo();
    const back = state.get('eq');
    assert(back.x === 1 && back.y === 2 && back.content === 'x+5', 'only the move is undone');
    assert(back.color === 'red' && back.scale === 2, 'peer styling is kept');
    state.applyRemoteItems([{ ...back, content: 'x+6', updatedBy: 'peer', updatedAt: back.updatedAt + 1 }]);
    history.redo();
    const forward = state.get('eq');
    assert(forward.x === 11 && forward.y === 12 && forward.content === 'x+6', 'redo only moves');
  });

  await test('HistoryManager per-user undo/redo preserves collaborators edits', () => {
    const state = new BoardState();
    const history = new HistoryManager(state, () => 'me');

    // Local user adds item A
    const a = state.upsertLocal(
      { id: 'a', type: 'latex', x: 0, y: 0, content: 'a', mode: 'math', color: 'ink', scale: 1, deleted: false },
      'me'
    );
    history.push([null], [a]);

    // Remote collaborator adds item B
    state.applyRemoteItems([
      {
        id: 'b',
        type: 'latex',
        x: 50,
        y: 50,
        content: 'b',
        mode: 'math',
        color: 'blue',
        scale: 1,
        deleted: false,
        updatedAt: Date.now() + 50,
        updatedBy: 'peer-1',
      },
    ]);

    assert(state.getAllActive().length === 2, 'both items active');

    // Undo removes A but keeps remote peer's B
    history.undo();
    assert(state.get('a').deleted === true, 'item a soft-deleted on undo');
    assert(state.get('b').deleted === false, 'remote item b preserved');

    // Redo restores A with a newer timestamp
    const deletedTs = state.get('a').updatedAt;
    history.redo();
    assert(state.get('a').deleted === false, 'item a restored on redo');
    assert(state.get('a').updatedAt > deletedTs, 'redo stamps fresher timestamp');
  });

  await test('Geometry stroke thinning, translation, and hit-testing (including single dot)', () => {
    const dense = [
      [0, 0, 0.5],
      [0.2, 0.2, 0.5],
      [0.4, 0.4, 0.5],
      [10, 0, 0.5],
      [10.1, 0.1, 0.5],
      [20, 0, 0.5],
    ];
    const thinned = thinStrokePoints(dense, 2);
    assert(thinned.length === 3, `Expected 3 thinned points, got ${thinned.length}`);
    assert(thinned[0][0] === 0 && thinned[2][0] === 20, 'endpoints preserved');

    const stroke = { points: thinned };
    assert(hitTestStroke(stroke, 5, 2, 5), 'hit near segment');
    assert(!hitTestStroke(stroke, 5, 15, 5), 'miss far from segment');

    const dot = { points: [[100, 100, 0.5]] };
    assert(hitTestStroke(dot, 103, 104, 6), 'hit single-point dot');
    assert(!hitTestStroke(dot, 120, 120, 6), 'miss single-point dot');

    const moved = translateStroke(stroke, 5, -3);
    assert(moved[0][0] === 5 && moved[0][1] === -3, 'translateStroke offsets points');
  });

  await test('Palette semantic colors flip between whiteboard and blackboard', () => {
    const wbInk = resolveColor('ink', 'whiteboard');
    const bbInk = resolveColor('ink', 'blackboard');
    assert(wbInk !== bbInk, 'ink adapts to theme');
    assert(resolveColor('unknown-color', 'whiteboard') === wbInk, 'unknown falls back to ink');
    assert(resolveStrokeWidth('lg') > resolveStrokeWidth('sm'), 'stroke widths ordered');
  });

  await test('renderLatexContent handles math, mixed mode, escaped $, and XSS escaping', () => {
    const mockKatex = {
      renderToString(expr, opts) {
        if (expr.includes('\\badcmd')) {
          if (opts.throwOnError) throw new Error('Undefined control sequence');
          return `<span class="katex-error">${escapeHtml(expr)}</span>`;
        }
        return `<span class="katex-${opts.displayMode ? 'display' : 'inline'}">${escapeHtml(expr)}</span>`;
      },
    };

    const mathRes = renderLatexContent(mockKatex, '\\frac{1}{2}', 'math');
    assert(mathRes.error === null, 'valid math has no error');
    assert(mathRes.html.includes('katex-display'), 'math mode uses display rendering');

    const errRes = renderLatexContent(mockKatex, '\\badcmd', 'math');
    assert(typeof errRes.error === 'string' && errRes.error.includes('Undefined'), 'invalid math reports error');

    const mixedRes = renderLatexContent(
      mockKatex,
      '<b>Price</b> is \\$5 and $x^2 + 1$\nNext: $$\\int_0^1 x\\,dx$$',
      'mixed'
    );
    assert(mixedRes.error === null, 'valid mixed mode has no error');
    assert(!mixedRes.html.includes('<b>'), 'raw HTML tags are escaped against XSS');
    assert(mixedRes.html.includes('&lt;b&gt;Price&lt;/b&gt;'), 'escaped HTML preserved as text');
    assert(mixedRes.html.includes('$5'), 'escaped dollar rendered literally');
    assert(mixedRes.html.includes('katex-inline'), 'inline math rendered');
    assert(mixedRes.html.includes('katex-display'), 'display math rendered');
    assert(mixedRes.html.includes('<br>'), 'newlines converted to <br>');
  });

  await test('MQTT binary framing handles multi-byte lengths (>127B) and fragmented chunks', () => {
    const len1 = encodeRemainingLength(127);
    assert(len1.length === 1 && len1[0] === 127, '1-byte remaining length');
    const len2 = encodeRemainingLength(128);
    assert(len2.length === 2 && len2[0] === 0x80 && len2[1] === 0x01, '2-byte remaining length');

    const payload1 = new TextEncoder().encode('hello');
    const payload2 = new Uint8Array(600);
    for (let i = 0; i < payload2.length; i++) payload2[i] = i & 0xff;

    const pkt1 = buildPublishPacket('nb1/topic-a', payload1);
    const pkt2 = buildPublishPacket('nb1/topic-b', payload2);

    // Concatenate both packets and feed in tiny fragmented chunks
    const stream = new Uint8Array(pkt1.length + pkt2.length);
    stream.set(pkt1, 0);
    stream.set(pkt2, pkt1.length);

    const parser = new MqttPacketParser();
    const decoded = [];
    for (let i = 0; i < stream.length; i += 7) {
      decoded.push(...parser.push(stream.subarray(i, Math.min(stream.length, i + 7))));
    }

    assert(decoded.length === 2, `Expected 2 packets, got ${decoded.length}`);
    assert(decoded[0].topic === 'nb1/topic-a', 'first topic matches');
    assert(new TextDecoder().decode(decoded[0].payload) === 'hello', 'first payload matches');
    assert(decoded[1].topic === 'nb1/topic-b', 'second topic matches');
    assert(decoded[1].payload.length === 600 && decoded[1].payload[599] === (599 & 0xff), 'second 600B payload intact');
  });

  await test('Room crypto derives opaque topic hash and roundtrips encrypted payloads', async () => {
    const a = await deriveRoomCrypto('math-secret-1234');
    const b = await deriveRoomCrypto('math-other-5678');
    assert(a.topicHash.length === 32, 'topicHash is 32 hex chars');
    assert(a.topicHash !== b.topicHash, 'different rooms get different topic hashes');
    assert(!a.topicHash.includes('math'), 'topicHash does not leak room name');

    const original = { type: 'items', items: [{ id: 'x', content: '\\frac{a}{b}' }] };
    const encoded = await encryptPayload(a.key, original);
    const decoded = await decryptPayload(a.key, encoded);
    assert(decoded && decoded.items[0].content === '\\frac{a}{b}', 'roundtrip payload matches');

    if (a.key && b.key) {
      // When Web Crypto AES-GCM is available, wrong room key must fail decryption
      const wrong = await decryptPayload(b.key, encoded);
      assert(wrong === null, 'wrong key rejected by AES-GCM');
    }
  });

  await test('Viewport centers world (0,0) across desktop and mobile stage sizes', () => {
    const vp = new Viewport();
    vp.setStageSize(1000, 600, true);
    const center = vp.worldToScreen(0, 0);
    assertClose(center.x, 500, 1e-5, 'initial center x');
    assertClose(center.y, 300, 1e-5, 'initial center y');

    // Resizing window keeps world center anchored
    vp.panBy(40, -20);
    const worldCenterBefore = vp.screenToWorld(500, 300);
    vp.setStageSize(400, 800, false);
    const worldCenterAfter = vp.screenToWorld(200, 400);
    assertClose(worldCenterBefore.x, worldCenterAfter.x, 1e-5, 'resize preserves center x');
    assertClose(worldCenterBefore.y, worldCenterAfter.y, 1e-5, 'resize preserves center y');

    // Reset re-centers (0, 0) in current stage
    vp.reset();
    const resetCenter = vp.worldToScreen(0, 0);
    assertClose(resetCenter.x, 200, 1e-5, 'reset center x');
    assertClose(resetCenter.y, 400, 1e-5, 'reset center y');
  });

  await test('BoardActions commit, recolor, duplicate, delete, and undo cleanly', () => {
    const state = new BoardState();
    const vp = new Viewport();
    const history = new HistoryManager(state, () => 'me');
    let selectedId = null;
    const actions = createBoardActions({
      state,
      history,
      viewport: vp,
      getClientId: () => 'me',
      getSelectedId: () => selectedId,
      setSelectedId: (id) => {
        selectedId = id;
      },
    });

    const node = actions.commitLatex({ id: null, wx: 0, wy: 0, content: 'x^2', mode: 'math', color: 'ink', scale: 1.75 });
    assert(node && state.getAllActive().length === 1 && node.scale === 1.75, 'created latex node with matched scale');

    // Update omitting scale preserves existing scale (LatexEditorUI path)
    const edited = actions.commitLatex({ id: node.id, content: 'x^3', mode: 'math', color: 'ink' });
    assert(edited && edited.scale === 1.75 && edited.content === 'x^3', 'update preserves scale when omitted');

    selectedId = node.id;
    actions.recolorSelected('blue');
    assert(state.get(node.id).color === 'blue', 'recolored selected');

    const dup = actions.duplicateSelected();
    assert(dup && dup.id !== node.id && state.getAllActive().length === 2, 'duplicated selected');
    assert(selectedId === dup.id, 'selection moved to duplicate');

    actions.deleteSelected();
    assert(state.getAllActive().length === 1 && selectedId === null, 'deleted duplicate');

    // Refuses to resurrect a deleted tombstone on update
    const zombie = actions.commitLatex({ id: dup.id, content: 'zombie', mode: 'math', color: 'ink' });
    assert(zombie === null && state.get(dup.id).deleted === true, 'refuses to resurrect deleted tombstone');

    history.undo();
    assert(state.getAllActive().length === 2, 'undo restored deleted duplicate');
  });

  await test('Palette supports whiteboard, yellow pad, and blackboard surfaces', () => {
    assert(normalizeTheme('yellow') === 'yellow', 'yellow theme accepted');
    assert(normalizeTheme('bogus') === 'whiteboard', 'unknown theme defaults to whiteboard');
    assert(nextTheme('whiteboard') === 'yellow', 'whiteboard -> yellow');
    assert(nextTheme('yellow') === 'blackboard', 'yellow -> blackboard');
    assert(nextTheme('blackboard') === 'whiteboard', 'blackboard -> whiteboard');

    const yellowSurface = resolveSurface('yellow');
    assert(yellowSurface.paperBg === '#faf2cf', 'yellow paper hex');
    assert(yellowSurface.doubleHeaderRule === true, 'yellow legal pad double header rule');
    assert(resolveColor('amber', 'yellow') !== resolveColor('amber', 'whiteboard'), 'yellow amber darkened for contrast');
  });

  await test('Notebook geometry computes A4/A5 rects, O(1) page culling, and mm roundtrip', () => {
    const p0 = getPageRect('a4', 0);
    const p1 = getPageRect('a4', 1);
    assert(p0.width === 794 && p0.height === 1123, 'A4 96dpi dimensions');
    assert(p0.x === -397 && p0.y === 0, 'A4 page 0 centered horizontally at y=0');
    assert(p1.y === 1123 + PAGE_SPECS.a4.gapPx, 'A4 page 1 offset by height + gap');

    const a5 = getPageRect('a5', 0);
    assert(a5.width === 559 && a5.height === 794, 'A5 portrait dimensions');
    const a5Land = getPageRect('a5', 0, 'landscape');
    assert(a5Land.width === 794 && a5Land.height === 559, 'A5 landscape dimensions (cut A4 width)');
    const a4LandSpec = getPageSpec('a4', 'landscape');
    assert(a4LandSpec.widthMm === 297 && a4LandSpec.heightMm === 210, 'A4 landscape mm');
    const landMm = worldToPageMm('a5', 0, 0, a5Land.height / 2, 'landscape');
    assertClose(landMm.xMm, 105, 1e-4, 'A5 landscape horizontal center = 105mm');
    assertClose(landMm.yMm, 74, 1e-4, 'A5 landscape vertical center = 74mm');
    assert(getAllPageRects('a5', 3).length === 3, '3 A5 pages');

    assert(getPageIndexAtPoint('a4', 3, 0, 500) === 0, 'point on page 0');
    assert(getPageIndexAtPoint('a4', 3, 0, 1140) === -1, 'point in gap returns -1');
    assert(getPageIndexAtPoint('a4', 3, 0, 1300) === 1, 'point on page 1');
    assert(getNearestPageIndex('a4', 3, 1140) === 0 || getNearestPageIndex('a4', 3, 1140) === 1, 'nearest clamped');

    const vis = getVisiblePageIndices('a4', 10, { minX: -500, minY: 1100, maxX: 500, maxY: 2400 });
    assert(vis.join(',') === '0,1,2', `expected visible pages 0,1,2 got ${vis.join(',')}`);

    const mm = worldToPageMm('a4', 1, 0, p1.y + p1.height / 2);
    assertClose(mm.xMm, 105, 1e-4, 'A4 horizontal center = 105mm');
    assertClose(mm.yMm, 148.5, 1e-4, 'A4 vertical center = 148.5mm');
    const back = pageMmToWorld('a4', 1, mm.xMm, mm.yMm);
    assertClose(back.wx, 0, 1e-4, 'roundtrip wx');
    assertClose(back.wy, p1.y + p1.height / 2, 1e-4, 'roundtrip wy');

    const clean = sanitizeBoardConfig({ layout: 'bogus', pattern: 'lines', pageCount: 999 });
    assert(clean.layout === 'infinite' && clean.pattern === 'lines' && clean.pageCount === MAX_PAGES, 'config sanitized');
    assert(!isValidBoardConfig([]), 'array rejected by isValidBoardConfig');
    assert(getPageRect('a4', NaN) === null && getPageRect('a4', Infinity) === null, 'non-finite pageIndex rejected');
  });

  await test('clampNotebookWheelPan enforces one-way soft bounds and suppresses horizontal drift', () => {
    // Infinite mode returns null (lets wheel zoom normally)
    assert(
      clampNotebookWheelPan({
        layout: 'infinite',
        pageCount: 1,
        vpX: 600,
        vpY: 400,
        scale: 1,
        stageWidth: 1280,
        stageHeight: 800,
        dx: 0,
        dy: -100,
      }) === null,
      'infinite returns null'
    );

    // A4 portrait at 100% on 1280x800: page fits horizontally, overflows vertically
    // Scrolling down advances Y, suppresses small horizontal trackpad drift
    const down = clampNotebookWheelPan({
      layout: 'a4',
      orientation: 'portrait',
      pageCount: 2,
      vpX: 640,
      vpY: 72,
      scale: 1,
      stageWidth: 1280,
      stageHeight: 800,
      dx: -5,
      dy: -100,
    });
    assert(down.dx === 0 && down.dy === -100, `expected dx=0 dy=-100, got ${down.dx},${down.dy}`);

    // Scrolling up at top of Page 1 stops cleanly at topPad (72)
    const atTop = clampNotebookWheelPan({
      layout: 'a4',
      orientation: 'portrait',
      pageCount: 2,
      vpX: 640,
      vpY: 72,
      scale: 1,
      stageWidth: 1280,
      stageHeight: 800,
      dx: 0,
      dy: 100,
    });
    assert(atTop.dy === 0, 'clamped at top of Page 1');

    // One-way: if user manually panned off-page above Page 1 (vpY = 500), wheeling up does not snap, wheeling down moves back smoothly
    const offPageUp = clampNotebookWheelPan({
      layout: 'a4',
      orientation: 'portrait',
      pageCount: 2,
      vpX: 640,
      vpY: 500,
      scale: 1,
      stageWidth: 1280,
      stageHeight: 800,
      dx: 0,
      dy: 100,
    });
    assert(offPageUp.dy === 0, 'does not push further off-page or snap');

    const offPageReturn = clampNotebookWheelPan({
      layout: 'a4',
      orientation: 'portrait',
      pageCount: 2,
      vpX: 640,
      vpY: 500,
      scale: 1,
      stageWidth: 1280,
      stageHeight: 800,
      dx: 0,
      dy: -100,
    });
    assert(offPageReturn.dy === -100, 'smoothly scrolls back toward pages without snapping');

    // Zoomed-in A4 (200% = 1588px > 1280px): horizontal panning works freely
    const zoomedPanX = clampNotebookWheelPan({
      layout: 'a4',
      orientation: 'portrait',
      pageCount: 1,
      vpX: 640,
      vpY: 72,
      scale: 2,
      stageWidth: 1280,
      stageHeight: 800,
      dx: -80,
      dy: 0,
    });
    assert(zoomedPanX.dx === -80, 'horizontal pan works when zoomed wider than viewport');
  });

  await test('BoardState LWW config stays isolated from clearLocal and protects late joiners', () => {
    const state = new BoardState();
    assert(!state.hasExplicitConfig() && state.getConfigForSync() === null, 'unconfigured default not broadcast');

    // Unconfigured remote default (updatedAt: 0) is rejected
    assert(!shouldAcceptConfig(state.getConfig(), { layout: 'a4', pageCount: 2, pattern: 'lines', updatedAt: 0, updatedBy: 'p' }), 'reject updatedAt=0');

    // Configured remote room config accepted immediately
    const accepted = state.applyRemoteConfig({ layout: 'a4', pageCount: 3, pattern: 'lines', updatedAt: 500, updatedBy: 'peer-a' });
    assert(accepted && state.getConfig().layout === 'a4' && state.getConfig().pageCount === 3, 'remote config accepted');

    // Add drawable item and clear board -> config MUST remain intact
    state.upsertLocal({ id: 's1', type: 'stroke', color: 'ink', size: 'md', points: [[0, 100, 0.5]], deleted: false }, 'me');
    const { after } = state.clearLocal('me');
    assert(after.length === 1 && state.getAllActive().length === 0, 'drawable cleared');
    assert(state.getConfig().layout === 'a4' && state.getConfig().pageCount === 3, 'config preserved after clearLocal');

    // Older remote config rejected; tie-breaker accepts higher clientId
    assert(!state.applyRemoteConfig({ layout: 'infinite', pageCount: 1, pattern: 'blank', updatedAt: 400, updatedBy: 'peer-z' }), 'stale config rejected');
    assert(state.applyRemoteConfig({ layout: 'a5', pageCount: 2, pattern: 'dotted', updatedAt: 500, updatedBy: 'peer-b' }), 'tie-breaker higher clientId wins');
  });

  await test('Viewport.fitRect frames A4 cleanly on 375px mobile and 1440px desktop', () => {
    const vp = new Viewport();
    const p0 = getPageRect('a4', 0);

    vp.setStageSize(375, 667, true);
    vp.fitRect(p0);
    assert(vp.scale < 0.5 && vp.scale >= MIN_SCALE, `mobile A4 fit scale expected <0.5, got ${vp.scale}`);
    const leftEdge = vp.worldToScreen(p0.x, p0.y);
    const rightEdge = vp.worldToScreen(p0.right, p0.y);
    assert(leftEdge.x >= 10 && rightEdge.x <= 365, 'mobile A4 fits horizontally with padding');
    assert(leftEdge.y >= 56, 'mobile A4 starts below top room bar');

    vp.setStageSize(1440, 900, true);
    vp.fitRect(p0);
    assertClose(vp.scale, 1, 1e-6, 'desktop A4 capped at 100% scale');
    const center = vp.worldToScreen(0, 0);
    assertClose(center.x, 720, 1e-4, 'desktop A4 centered horizontally');
  });

  await test('BoardActions manages notebook layout, pattern, adding/removing pages safely', () => {
    const state = new BoardState();
    const vp = new Viewport();
    vp.setStageSize(1200, 800, true);
    const history = new HistoryManager(state, () => 'me');
    let selectedId = null;
    const actions = createBoardActions({
      state,
      history,
      viewport: vp,
      getClientId: () => 'me',
      getSelectedId: () => selectedId,
      setSelectedId: (id) => {
        selectedId = id;
      },
    });

    actions.setLayout('a4');
    actions.setOrientation('landscape');
    actions.setPattern('lines');
    assert(
      state.getConfig().layout === 'a4' &&
        state.getConfig().orientation === 'landscape' &&
        state.getConfig().pattern === 'lines',
      'layout, orientation & pattern set'
    );
    actions.setOrientation('portrait');

    const added = actions.addPage();
    assert(added && added.addedIndex === 1 && state.getConfig().pageCount === 2, 'added page 2');

    // jumpToPage preserves exact relative spot (localX, localY) and zoom level across pages
    actions.focusPage(0);
    vp.zoomAt(1.5, 600, 400);
    vp.panBy(-60, -240);
    const p0Rect = getPageRect('a4', 0);
    const p1Rect = getPageRect('a4', 1);
    const beforeCenter = vp.screenToWorld(600, 400);
    const relXBefore = beforeCenter.x - p0Rect.x;
    const relYBefore = beforeCenter.y - p0Rect.y;
    const scaleBefore = vp.scale;

    actions.jumpToPage(1);
    const afterCenter = vp.screenToWorld(600, 400);
    assertClose(vp.scale, scaleBefore, 1e-6, 'jumpToPage preserves zoom');
    assertClose(afterCenter.x - p1Rect.x, relXBefore, 1e-4, 'jumpToPage preserves relative X');
    assertClose(afterCenter.y - p1Rect.y, relYBefore, 1e-4, 'jumpToPage preserves relative Y');

    // Place a stroke strictly on page 2
    const p1 = getPageRect('a4', 1);
    state.upsertLocal({ id: 's-p2', type: 'stroke', color: 'blue', size: 'md', points: [[0, p1.y + 100, 0.5], [50, p1.y + 120, 0.5]], deleted: false }, 'me');
    assert(actions.getLastPageItemCount() === 1, 'detected 1 item on last page');

    actions.removeLastPage({ clearItems: true });
    assert(state.getConfig().pageCount === 1, 'removed page 2');
    assert(state.getAllActive().length === 0, 'cleared page 2 item');

    // Undo restores the cleared item cleanly
    history.undo();
    assert(state.getAllActive().length === 1, 'undo restored removed page item');
  });

  await test('LaTeX exporter generates valid multi-page TikZ + notebook preamble and escapes safely', () => {
    assert(tokenizeMixedLatex('a \\$5 $x^2$ $$y$$').length === 4, 'tokenizeMixedLatex splits cleanly');
    const escapedBackslashToks = tokenizeMixedLatex('$a\\\\$ and $$unclosed $b$');
    assert(escapedBackslashToks[0].type === 'inline' && escapedBackslashToks[0].value === 'a\\\\', '\\\\$ closes inline math');
    assert(escapedBackslashToks.some((t) => t.type === 'text' && t.value.includes('$$unclosed')), 'unclosed $$ stays text');

    assert(escapeLatexText('100% of #1 & a_b {c} ~^\\').includes('100\\%') && escapeLatexText('\\').includes('\\textbackslash{}'), 'escapeLatexText escapes specials');
    assert(stripLatexComments('x + 1 % comment\n100\\% + y \\\\% strip') === 'x + 1 \n100\\% + y \\\\', 'stripLatexComments preserves \\% and strips \\\\%');
    assert(sanitizeMathForLatex('\\begin{align*}a&=b\\end{align*}').includes('\\begin{aligned}'), 'align* adapted to aligned');
    assert(sanitizeMathForLatex('\\begin{split}a&=b\\end{split}').includes('\\begin{aligned}'), 'split adapted to aligned');
    assert(sanitizeMathForLatex('\\color{#ff00aa}x + α ∈ ℝ').includes('\\color[HTML]{FF00AA}'), 'hex color adapted to xcolor HTML');
    assert(sanitizeMathForLatex('α ∈ ℝ').includes('\\alpha') && sanitizeMathForLatex('α ∈ ℝ').includes('\\mathbb{R}'), 'Unicode math converted');
    assert(sanitizeMathForLatex('a = 1 \\\\ b = 2').includes('\\begin{array}'), 'top-level line break wrapped in array');
    assert(sanitizeMathForLatex('{\\begin{pmatrix}a\\\\b\\end{pmatrix}}').indexOf('\\begin{array}') === -1, 'nested pmatrix \\\\ not wrapped');
    assert(sanitizeMathForLatex('% only comment\n\n') === '', 'comment-only math sanitizes to empty');

    const p0 = getPageRect('a4', 0);
    const p1 = getPageRect('a4', 1);
    const items = [
      // Multi-point smooth stroke on page 1
      {
        id: 's1',
        type: 'stroke',
        color: 'blue',
        size: 'md',
        points: [
          [-100, 120, 0.5],
          [-50, 140, 0.5],
          [0, 130, 0.5],
          [60, 160, 0.5],
        ],
        deleted: false,
      },
      // Single-point dot on page 1
      {
        id: 's-dot',
        type: 'stroke',
        color: 'red',
        size: 'lg',
        points: [[10, 200, 0.5]],
        deleted: false,
      },
      // Boundary-crossing stroke spanning page 1 -> page 2
      {
        id: 's-cross',
        type: 'stroke',
        color: 'ink',
        size: 'sm',
        points: [
          [0, p0.bottom - 30, 0.5],
          [0, p1.y + 40, 0.5],
        ],
        deleted: false,
      },
      // Wild coordinate stroke (must be clipped safely below TeX \maxdimen)
      {
        id: 's-wild',
        type: 'stroke',
        color: 'green',
        size: 'sm',
        points: [
          [0, 300, 0.5],
          [100000, 100000, 0.5],
        ],
        deleted: false,
      },
      // Math node with align* on page 1
      {
        id: 'l1',
        type: 'latex',
        x: -200,
        y: 220,
        content: '\\begin{align*}f(x) &= x^2\\end{align*}',
        mode: 'math',
        color: 'ink',
        scale: 1.2,
        deleted: false,
      },
      // Mixed node with special chars, Unicode, interval starting with [, and broken inline math on page 2
      {
        id: 'l2',
        type: 'latex',
        x: -180,
        y: p1.y + 120,
        content: 'Note: 100% & \\$5 → $x + 1$\n[0, 1] interval\n$$\\int_0^1 t\\,dt$$\nBad: $\\frac{1$',
        mode: 'mixed',
        color: 'purple',
        scale: 1,
        width: 280,
        deleted: false,
      },
      // Broken pure math node on page 2 -> safe \detokenize fallback
      {
        id: 'l-bad',
        type: 'latex',
        x: -100,
        y: p1.y + 300,
        content: '\\frac{1}{2',
        mode: 'math',
        color: 'amber',
        scale: 1,
        deleted: false,
      },
    ];

    const res = generateLatexDocument({
      roomId: 'calc-101',
      items,
      config: { layout: 'a4', pageCount: 2, pattern: 'lines', updatedAt: 1, updatedBy: 'me' },
      theme: 'yellow',
    });

    assert(res.pageCount === 2, '2 pages exported');
    assert(res.tex.includes('paperwidth=210mm,paperheight=297mm'), 'A4 geometry emitted');
    assert(res.tex.includes('\\definecolor{nbPaperBg}{HTML}{FAF2CF}'), 'yellow paper color emitted');
    assert(res.tex.includes('\\pagecolor{nbPaperBg}'), 'pagecolor emitted');
    assert(res.tex.includes('nbMarginRule'), 'margin rule emitted for lined notebook');
    assert(res.tex.includes('.. controls ('), 'cubic Bézier curve emitted for smooth stroke');
    assert(res.tex.includes('\\fill[nbRed]'), 'single-point dot emitted as \\fill circle');
    assert(res.tex.includes('\\newpage'), 'multipage separator emitted');
    assert(res.tex.includes('\\begin{aligned}'), 'align* adapted');
    assert(res.tex.includes('100\\% \\& \\$5'), 'mixed text specials escaped');
    assert(res.tex.includes('\\\\{}\n[0, 1]'), '\\\\{} guards leading [ on next line');
    assert(res.tex.includes('$\\rightarrow$'), 'Unicode arrow mapped safely');
    assert(res.tex.includes('\\texttt{\\textbackslash{}frac\\{1\\}\\{2}'), 'broken unbalanced math escaped safely without \\detokenize');
    assert(!res.tex.includes('\\detokenize{'), 'no unsafe \\detokenize emitted');
    assert(!res.tex.includes('100000'), 'wild coordinates clipped away');

    // Empty infinite board should still generate a valid 1-page A4 document
    const emptyRes = generateLatexDocument({
      roomId: 'empty',
      items: [],
      config: { layout: 'infinite', pageCount: 1, pattern: 'dotted', updatedAt: 0, updatedBy: '' },
      theme: 'blackboard',
    });
    assert(emptyRes.pageCount === 1 && emptyRes.tex.includes('\\definecolor{nbPaperBg}{HTML}{14191F}'), 'blackboard infinite empty export valid');
    assert(emptyRes.tex.includes('dash pattern=on 0.01mm'), 'dotted pattern macro emitted');

    // Huge infinite canvas board must scale lines safely without degenerate \foreach step
    const hugeRes = generateLatexDocument({
      roomId: 'huge',
      items: [
        { id: 'h1', type: 'stroke', color: 'ink', size: 'md', points: [[-30000, 0, 0.5], [30000, 20000, 0.5]], deleted: false },
      ],
      config: { layout: 'infinite', pageCount: 1, pattern: 'lines', updatedAt: 1, updatedBy: 'me' },
      theme: 'whiteboard',
    });
    assert(hugeRes.pageCount === 1 && hugeRes.tex.includes('paperwidth=297mm,paperheight=210mm'), 'wide infinite auto-fits A4 landscape');
    // A5 Landscape LaTeX export emits exact 210mm x 148mm geometry
    const a5LandRes = generateLatexDocument({
      roomId: 'a5-land',
      items: [],
      config: { layout: 'a5', orientation: 'landscape', pageCount: 1, pattern: 'lines', updatedAt: 1, updatedBy: 'me' },
      theme: 'yellow',
    });
    assert(
      a5LandRes.tex.includes('paperwidth=210mm,paperheight=148mm'),
      'A5 landscape geometry emitted'
    );
  });

  if (typeof document !== 'undefined' && typeof window !== 'undefined') {
    await test('PDF exporter builds multipage inline-SVG + KaTeX print DOM and cleans up on afterprint', async () => {
      const printRoot = document.createElement('div');
      printRoot.id = 'test-print-root';
      printRoot.setAttribute('aria-hidden', 'true');
      document.body.appendChild(printRoot);

      const origPrint = window.print;
      const origTitle = document.title;
      let printCalls = 0;
      let snapPageCount = 0;
      let snapHasYellowRect = false;
      let snapHasPath = false;
      let snapHasLatex = false;
      let snapPageRule = '';

      window.print = () => {
        printCalls++;
        const pages = printRoot.querySelectorAll('.print-page');
        snapPageCount = pages.length;
        snapHasYellowRect = Boolean(printRoot.querySelector('svg rect[fill="#faf2cf"]'));
        snapHasPath = Boolean(printRoot.querySelector('svg path[stroke]'));
        snapHasLatex = Boolean(printRoot.querySelector('.print-latex-node'));
        snapPageRule = document.getElementById('nanoboard-print-page-style')?.textContent || '';
      };

      try {
        const p1 = getPageRect('a4', 1);
        const mockKatex = {
          renderToString(expr) {
            return `<span class="katex">${escapeHtml(expr)}</span>`;
          },
        };
        const res = await exportBoardPdf({
          printRoot,
          roomId: 'pdf-test',
          items: [
            { id: 's1', type: 'stroke', color: 'blue', size: 'md', points: [[-50, 120, 0.5], [50, 160, 0.5]], deleted: false },
            { id: 's2', type: 'stroke', color: 'ink', size: 'sm', points: [[0, p1.y + 100, 0.5]], deleted: false },
            { id: 'l1', type: 'latex', x: -100, y: 200, content: 'x^2 + 1', mode: 'math', color: 'ink', scale: 1, deleted: false },
          ],
          config: { layout: 'a4', pageCount: 2, pattern: 'lines', updatedAt: 1, updatedBy: 'me' },
          theme: 'yellow',
          katex: mockKatex,
        });

        assert(res.pageCount === 2, 'exported 2 pages');
        assert(printCalls === 1, 'window.print invoked once');
        assert(snapPageCount === 2, `expected 2 .print-page elements, got ${snapPageCount}`);
        assert(snapHasYellowRect, 'inline SVG foreground yellow rect present');
        assert(snapHasPath, 'inline SVG vector stroke/rule path present');
        assert(snapHasLatex, 'KaTeX DOM node present in print layer');
        assert(snapPageRule.includes('size: 210mm 297mm'), `unexpected @page rule: ${snapPageRule}`);
        assert(document.title === 'pdf-test-notes', 'temporary PDF filename title set');

        window.dispatchEvent(new Event('afterprint'));
        await new Promise((r) => setTimeout(r, 420));

        assert(printRoot.innerHTML === '', 'printRoot cleaned after afterprint');
        assert(!document.getElementById('nanoboard-print-page-style'), 'dynamic @page style removed');
        assert(document.title === origTitle, 'document.title restored');
      } finally {
        window.print = origPrint;
        document.title = origTitle;
        printRoot.remove();
        document.getElementById('nanoboard-print-page-style')?.remove();
      }
    });
  }

  await test('Storage defaults match system theme, default to dotted, and remember user prefs', () => {
    const hadWindow = typeof globalThis.window !== 'undefined';
    const origMatchMedia = hadWindow ? globalThis.window.matchMedia : undefined;
    const origStorageDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');

    const mem = new Map();
    const fakeStorage = {
      getItem: (k) => (mem.has(k) ? mem.get(k) : null),
      setItem: (k, v) => mem.set(k, String(v)),
      removeItem: (k) => mem.delete(k),
      clear: () => mem.clear(),
    };
    let darkSystem = true;
    const fakeMatchMedia = (q) => ({ matches: darkSystem && q.includes('dark') });
    let mockedStorage = false;

    try {
      if (!hadWindow) {
        /** @type {any} */ (globalThis).window = { matchMedia: fakeMatchMedia };
      } else {
        globalThis.window.matchMedia = fakeMatchMedia;
      }
      try {
        Object.defineProperty(globalThis, 'localStorage', {
          configurable: true,
          writable: true,
          value: fakeStorage,
        });
        mockedStorage = true;
      } catch {
        // Fallback if browser locks localStorage property
      }

      if (mockedStorage) {
        assert(!hasSavedTheme(), 'no theme saved initially');
        assert(getSystemTheme() === 'blackboard', 'dark system maps to blackboard');
        assert(loadTheme() === 'blackboard', 'unsaved theme follows dark system');

        darkSystem = false;
        assert(getSystemTheme() === 'whiteboard', 'light system maps to whiteboard');
        assert(loadTheme() === 'whiteboard', 'unsaved theme follows light system');

        assert(loadDefaultPattern() === 'dotted', 'default pattern is dotted');
        assert(loadDefaultLayout() === 'infinite', 'default layout is infinite');
        assert(loadDefaultOrientation() === 'portrait', 'default orientation is portrait');

        saveTheme('yellow');
        darkSystem = true;
        assert(hasSavedTheme(), 'explicit theme marked saved');
        assert(loadTheme() === 'yellow', 'explicit theme overrides system theme');

        saveDefaultPattern('lines');
        saveDefaultLayout('a5');
        saveDefaultOrientation('landscape');
        assert(loadDefaultPattern() === 'lines', 'saved pattern persists');
        assert(loadDefaultLayout() === 'a5', 'saved layout persists');
        assert(loadDefaultOrientation() === 'landscape', 'saved orientation persists');

        assert(!loadCompactToolbar(), 'compact toolbar defaults off');
        saveCompactToolbar(true);
        assert(loadCompactToolbar(), 'compact toolbar preference persists');
      }
    } finally {
      if (!hadWindow) {
        delete (/** @type {any} */ (globalThis).window);
      } else {
        globalThis.window.matchMedia = origMatchMedia;
      }
      if (mockedStorage) {
        if (origStorageDesc) {
          Object.defineProperty(globalThis, 'localStorage', origStorageDesc);
        } else {
          delete (/** @type {any} */ (globalThis).localStorage);
        }
      }
    }
  });

  return results;
}
