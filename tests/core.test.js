import { createEventBus } from '../src/core/eventBus.js';
import { Viewport, MIN_SCALE, MAX_SCALE } from '../src/core/viewport.js';
import { BoardState, shouldAcceptItem } from '../src/core/state.js';
import { HistoryManager } from '../src/core/history.js';
import { createBoardActions } from '../src/core/actions.js';
import {
  thinStrokePoints,
  hitTestStroke,
  translateStroke,
} from '../src/model/geometry.js';
import { escapeHtml, renderLatexContent } from '../src/model/latex.js';
import { resolveColor, resolveStrokeWidth } from '../src/model/palette.js';
import {
  encodeRemainingLength,
  buildPublishPacket,
  MqttPacketParser,
} from '../src/sync/mqttCodec.js';
import { deriveRoomCrypto, encryptPayload, decryptPayload } from '../src/sync/crypto.js';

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

  return results;
}
