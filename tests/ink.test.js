import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { strokesToFeatures } from '../src/ink/features.js';
import { parseNbinBundle, runInference } from '../src/ink/runtime.js';
import {
  DEFAULT_INK_MODEL_ID,
  INK_MODELS,
  formatModelSize,
  getInkModel,
  resolveInkModelId,
} from '../src/ink/models.js';
import { SUPPORTED_ARCH_TYPES, loadRuntimeForArch } from '../src/ink/runtimes/index.js';
import { MathInkRecognizer } from '../src/ink/recognizer.js';
import { ctcGreedyDecode, ctcPrefixBeamSearch, decodeTokenIds } from '../src/ink/decoder.js';
import {
  sanitizeLiveLatex,
  scoreLatexSyntax,
  filterValidAlternatives,
  adaptRecognitionAlternatives,
  joinContinuationLatex,
  joinSpliceLatex,
  tokenizeLatexTopLevel,
  chunkLatexTerms,
  extractNeighborContext,
} from '../src/ink/mathAst.js';
import {
  shouldAutoCommitNewStroke,
  detectScribbleErase,
  computeCommittedPlacement,
  findContinuationTarget,
  orderStrokesSpatially,
} from '../src/ink/geometry.js';

const ASSETS_DIR = path.resolve('src/ink/assets');
const VECTOR_CANDIDATES = [
  path.resolve('../nanoboard-ink/exports/v1_human_ft/test_vectors.json'),
  path.resolve('src/ink/assets/test_vectors.json'),
];

function findVectorsPath() {
  for (const p of VECTOR_CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

test('JS features + runtime match PyTorch NBIN dequantized logits (< 1e-4)', () => {
  assert.ok(fs.existsSync(path.join(ASSETS_DIR, 'model.bin')), 'Expected src/ink/assets/model.bin');
  assert.ok(fs.existsSync(path.join(ASSETS_DIR, 'manifest.json')), 'Expected src/ink/assets/manifest.json');

  const manifest = JSON.parse(fs.readFileSync(path.join(ASSETS_DIR, 'manifest.json'), 'utf8'));
  const rawBuf = fs.readFileSync(path.join(ASSETS_DIR, 'model.bin'));
  const arrayBuffer = rawBuf.buffer.slice(rawBuf.byteOffset, rawBuf.byteOffset + rawBuf.byteLength);

  const tLoad0 = performance.now();
  const model = parseNbinBundle(arrayBuffer, manifest);
  const loadMs = performance.now() - tLoad0;

  const vecPath = findVectorsPath();
  if (!vecPath) {
    // Even without sibling nanoboard-ink test_vectors.json, verify forward pass runs cleanly
    const { data, length } = strokesToFeatures([[[0, 0], [30, 0]], [[0, 10], [30, 10]]], manifest.features);
    const { logits, tOut, vocabSize } = runInference(model, data, length);
    assert.ok(tOut > 0 && logits.length === tOut * vocabSize);
    return;
  }

  const vectors = JSON.parse(fs.readFileSync(vecPath, 'utf8')).vectors;

  let overallMaxFeatDiff = 0;
  let overallMaxLogitDiff = 0;

  for (const vec of vectors) {
    // 1. Verify exact feature extraction parity from raw_strokes
    const { data: feats, length } = strokesToFeatures(vec.raw_strokes, manifest.features);
    assert.equal(length, vec.features.length, `Feature length mismatch for ${vec.name}`);

    let maxFeatDiff = 0;
    for (let t = 0; t < length; t++) {
      for (let c = 0; c < 8; c++) {
        const d = Math.abs(feats[t * 8 + c] - vec.features[t][c]);
        if (d > maxFeatDiff) maxFeatDiff = d;
      }
    }
    overallMaxFeatDiff = Math.max(overallMaxFeatDiff, maxFeatDiff);
    assert.ok(maxFeatDiff < 1e-4, `Feature diff ${maxFeatDiff} >= 1e-4 on ${vec.name}`);

    // 2. Verify exact forward inference parity against PyTorch dequant_logits
    const tRun0 = performance.now();
    const { logits, tOut, vocabSize } = runInference(model, feats, length);
    const runMs = performance.now() - tRun0;

    assert.equal(tOut, vec.t_out, `tOut mismatch for ${vec.name}`);
    assert.equal(vocabSize, manifest.vocab.length);

    let maxLogitDiff = 0;
    for (let t = 0; t < tOut; t++) {
      for (let v = 0; v < vocabSize; v++) {
        const d = Math.abs(logits[t * vocabSize + v] - vec.dequant_logits[t][v]);
        if (d > maxLogitDiff) maxLogitDiff = d;
      }
    }
    overallMaxLogitDiff = Math.max(overallMaxLogitDiff, maxLogitDiff);
    assert.ok(maxLogitDiff < 1e-4, `Logit diff ${maxLogitDiff} >= 1e-4 on ${vec.name}`);

    // 3. Verify greedy decode + beam search match expected tokens/LaTeX
    const greedyIds = ctcGreedyDecode(logits, tOut, vocabSize, model.blankId);
    assert.deepEqual(greedyIds, vec.expected_token_ids, `Greedy IDs mismatch on ${vec.name}`);
    assert.equal(decodeTokenIds(greedyIds, manifest.vocab), vec.expected_latex);

    const beams = ctcPrefixBeamSearch(logits, tOut, vocabSize, 5, model.blankId);
    assert.ok(beams.length >= 1);
    console.log(
      `  [parity] ${vec.name}: T=${length}->${tOut}, featDiff=${maxFeatDiff.toExponential(2)}, ` +
        `logitDiff=${maxLogitDiff.toExponential(2)}, pred="${vec.expected_latex}", infer=${runMs.toFixed(1)}ms`
    );
  }

  // Benchmark a realistic 160-point (~40-frame) equation latency
  const synth160 = new Float32Array(160 * 8);
  const tBench0 = performance.now();
  runInference(model, synth160, 160);
  const benchMs = performance.now() - tBench0;
  console.log(
    `  [summary] load=${loadMs.toFixed(1)}ms, maxFeatDiff=${overallMaxFeatDiff.toExponential(2)}, ` +
      `maxLogitDiff=${overallMaxLogitDiff.toExponential(2)}, 160pt_infer=${benchMs.toFixed(1)}ms`
  );
});

test('mathAst sanitizes broken CTC outputs and balances braces cleanly', () => {
  // Real test-set failure case: stray excess `}`
  assert.equal(
    sanitizeLiveLatex('\\prod_{\\sigma\\in G_F}}\\sigma(J^{a_{\\sigma}})'),
    '\\prod_{\\sigma\\in G_F}\\sigma(J^{a_{\\sigma}})'
  );
  // Incomplete fraction mid-stroke (including nested braces!) gets a clean \square placeholder
  assert.equal(sanitizeLiveLatex('\\frac{a+b'), '\\frac{a+b}{\\square}');
  assert.equal(sanitizeLiveLatex('\\frac{a^{2}}'), '\\frac{a^{2}}{\\square}');
  assert.equal(sanitizeLiveLatex('x^'), 'x^{\\square}');
  assert.equal(sanitizeLiveLatex('\\begin{matrix}1\\\\2'), '\\begin{matrix}1\\\\2\\end{matrix}');
  // Operator prettifier
  assert.equal(sanitizeLiveLatex('sin(x)+log(2)', { prettifyOps: true }), '\\sin (x)+\\log (2)');
});

test('detectScribbleErase recognizes zig-zag scratch-out over existing ink', () => {
  const existing = [
    [
      [10, 10],
      [20, 40],
      [30, 10],
    ],
    [
      [120, 10],
      [130, 40],
    ],
  ];
  const scratch = [
    [5, 15],
    [35, 18],
    [6, 22],
    [36, 25],
    [5, 30],
    [35, 33],
    [6, 38],
    [35, 40],
    [8, 25],
    [34, 20],
  ];
  const normalStroke = [
    [5, 10],
    [15, 20],
    [25, 30],
    [35, 40],
    [40, 42],
    [45, 44],
    [50, 45],
    [55, 46],
    [60, 47],
    [65, 48],
  ];
  assert.deepEqual(detectScribbleErase(scratch, existing), [0]);
  assert.equal(detectScribbleErase(normalStroke, existing), null);

  // Zoomed-in 3x small exponent (8 world units wide) must still scribble-erase cleanly
  const tinyExisting = [[[10, 10], [15, 18], [18, 10]]];
  const tinyScratch = [
    [9, 11], [19, 12], [9, 13], [19, 14], [9, 15],
    [19, 16], [9, 17], [19, 18], [10, 14], [18, 12],
  ];
  assert.equal(detectScribbleErase(tinyScratch, tinyExisting, 1.0), null);
  assert.deepEqual(detectScribbleErase(tinyScratch, tinyExisting, 3.0), [0]);
});

test('scoreLatexSyntax demotes broken unary/script beams below valid math', () => {
  assert.equal(scoreLatexSyntax('X_{1}'), 0);
  assert.ok(scoreLatexSyntax('\\overline_{1}') < -5);
  assert.ok(scoreLatexSyntax('\\overline{_{1}') < -4);
  assert.ok(scoreLatexSyntax('x\\otimes\\mathbb') < -5);
  assert.ok(scoreLatexSyntax('x\\not') < -5);
  assert.ok(scoreLatexSyntax('a & b') < -4);
  assert.equal(scoreLatexSyntax('\\begin{matrix}a & b\\end{matrix}'), 0);
  assert.ok(scoreLatexSyntax('X_{1}') > scoreLatexSyntax('\\overline_{1}'));

  // Valid-only candidate filtering drops unparseable beams and promotes valid runner-ups (or returns empty)
  const isOk = (s) => !/\\mathbb$|\\not$/.test(s);
  const promoted = filterValidAlternatives(
    [
      { display: 'x\\otimes\\mathbb', commit: 'x\\otimes\\mathbb' },
      { display: 'x\\otimes H', commit: 'x\\otimes H' },
    ],
    isOk
  );
  assert.deepEqual(promoted, [{ display: 'x\\otimes H', commit: 'x\\otimes H' }]);
  const allBad = filterValidAlternatives(
    [
      { display: 'x\\otimes\\mathbb', commit: 'x\\otimes\\mathbb' },
      { display: 'x\\notin\\mathbb', commit: 'x\\notin\\mathbb' },
    ],
    isOk
  );
  assert.deepEqual(allBad, []);

  // adaptRecognitionAlternatives handles append prefix + chunk-only chipDisplay + validation
  const appendRes = adaptRecognitionAlternatives({
    alternatives: [
      { raw: '+\\mathbb', display: '+\\mathbb', commit: '+\\mathbb' },
      { raw: '+2', display: '+ 2', commit: '+ 2' },
    ],
    appendPrefix: 'x + 1',
    isValid: isOk,
  });
  assert.equal(appendRes.chunkDisplay, '+ 2');
  assert.equal(appendRes.displayLatex, 'x + 1 + 2');
  assert.equal(appendRes.alternatives.length, 1);
  assert.equal(appendRes.alternatives[0].chipDisplay, '+ 2');
});

test('shouldAutoCommitNewStroke triggers on new line below but keeps integral limits/denominators', () => {
  // Drawn equation on Line 1: y in [100..140], x in [50..200] (charH = 40)
  const line1 = [
    [[50, 100], [65, 140]],
    [[80, 100], [95, 140]],
    [[140, 100], [155, 140]],
    [[180, 100], [200, 140]],
  ];
  // Subscript / denominator just below Line 1 (y = 160, 0.5*h below maxY) -> SAME equation
  assert.equal(shouldAutoCommitNewStroke([205, 160], line1, 1.0), false);
  // Lower limit of integral (y = 170, 0.75*h below maxY) -> SAME equation
  assert.equal(shouldAutoCommitNewStroke([60, 170], line1, 1.0), false);
  // Upper limit / exponent (y = 70, 0.75*h above minY) -> SAME equation
  assert.equal(shouldAutoCommitNewStroke([205, 70], line1, 1.0), false);
  // New line clearly below (y = 225, > 1.6*40 = 64 below 140) -> AUTO-COMMIT!
  assert.equal(shouldAutoCommitNewStroke([55, 225], line1, 1.0), true);
  // Far right on board (x = 400, > 3.8*40 = 152 past 200) -> AUTO-COMMIT!
  assert.equal(shouldAutoCommitNewStroke([400, 120], line1, 1.0), true);

  // Drawing a wide fraction bar `-` first must NOT auto-commit when drawing numerator/denominator
  const fracBar = [[[100, 120], [220, 122]]];
  assert.equal(shouldAutoCommitNewStroke([150, 75], fracBar, 1.0), false);
  assert.equal(shouldAutoCommitNewStroke([150, 165], fracBar, 1.0), false);
});

test('computeCommittedPlacement matches drawn scale, handles flat symbols, and compensates padding', () => {
  // Normal tall expression: drawn 48px tall vs natural 24px KaTeX -> scale 2.0
  const normal = computeCommittedPlacement({
    inkBounds: { minX: 100, minY: 200, maxX: 260, maxY: 248 },
    naturalSize: { contentWidth: 80, contentHeight: 24, nodeHeight: 36, padX: 10, padY: 6 },
    viewportScale: 1.0,
  });
  assert.equal(normal.scale, 2);
  assert.equal(normal.wx, 80); // 100 - 10 * 2
  assert.equal(normal.wy, 188); // centerY 224 - (36 / 2) * 2

  // Flat minus sign (4px tall, 50px wide) must match width (~2.0) instead of collapsing to minScale
  const minus = computeCommittedPlacement({
    inkBounds: { minX: 100, minY: 200, maxX: 150, maxY: 204 },
    naturalSize: { contentWidth: 25, contentHeight: 20, nodeHeight: 32, padX: 10, padY: 6 },
    viewportScale: 1.0,
  });
  assert.equal(minus.scale, 2);
  assert.equal(minus.wx, 80);

  // Wide single-line equation (`a + b + c = 0`, 50px tall x 240px wide, inkH < 0.28*inkW) must match height (~2.27), NOT shrink to flat-symbol width!
  const wideEq = computeCommittedPlacement({
    inkBounds: { minX: 100, minY: 200, maxX: 340, maxY: 250 },
    naturalSize: { contentWidth: 160, contentHeight: 22, nodeHeight: 34, padX: 11.5, padY: 7.5 },
    viewportScale: 1.0,
  });
  assert.ok(wideEq.scale > 2.0, `Expected wide equation to match drawn height (~2.27), got ${wideEq.scale}`);

  // Large zoomed-out handwriting scales smoothly past old 4.0 ceiling (up to 8.0)
  const bigZoomedOut = computeCommittedPlacement({
    inkBounds: { minX: 0, minY: 0, maxX: 400, maxY: 132 },
    naturalSize: { contentWidth: 80, contentHeight: 24, nodeHeight: 36, padX: 11.5, padY: 7.5 },
    viewportScale: 0.4,
  });
  assert.equal(bigZoomedOut.scale, 5.5);
});

test('findContinuationTarget is append-only on right edge with strict non-oscillating hysteresis', () => {
  const node = {
    id: 'tex_1',
    bounds: { minX: 50, minY: 100, maxX: 200, maxY: 140 },
    scale: 1,
  };
  // Continuing right after equation -> append mode
  assert.deepEqual(findContinuationTarget([230, 120], [node], 1.0), { id: 'tex_1', mode: 'append' });
  // Starting right beside the last visible glyph (inside .latex-node 10px right padding) -> append mode!
  assert.deepEqual(findContinuationTarget([188, 120], [node], 1.0), { id: 'tex_1', mode: 'append' });
  // Touching equation body -> MUST NOT explode/append
  assert.equal(findContinuationTarget([90, 120], [node], 1.0), null);
  // Drawing a new line below (same point that triggers auto-commit) -> MUST NOT re-attach!
  assert.equal(findContinuationTarget([55, 225], [node], 1.0), null);
  // Far right (same point that triggers auto-commit) -> MUST NOT re-attach!
  assert.equal(findContinuationTarget([400, 120], [node], 1.0), null);

  // Large scaled equation (e.g. `\int` at scale 2.8) while zoomed in 2x -> right padding & normal space both attach
  const tallNode = {
    id: 'tex_tall',
    bounds: { minX: 50, minY: 100, maxX: 400, maxY: 260 },
    scale: 2.8,
  };
  assert.deepEqual(findContinuationTarget([360, 180], [tallNode], 2.0), { id: 'tex_tall', mode: 'append' });
  assert.deepEqual(findContinuationTarget([520, 180], [tallNode], 2.0), { id: 'tex_tall', mode: 'append' });
  assert.equal(findContinuationTarget([200, 180], [tallNode], 2.0), null);

  // Narrow 1-character node (`x`) protects its center for double-tap / hold-to-move
  const narrowNode = {
    id: 'tex_x',
    bounds: { minX: 100, minY: 100, maxX: 150, maxY: 150 },
    scale: 1.5,
  };
  assert.equal(findContinuationTarget([120, 125], [narrowNode], 1.0), null);
  assert.deepEqual(findContinuationTarget([142, 125], [narrowNode], 1.0), { id: 'tex_x', mode: 'append' });
});

test('tokenizeLatexTopLevel + chunkLatexTerms + extractNeighborContext enable calm semantic chunks', () => {
  const eq = '\\int_{0}^{1} x^{2} + \\frac{a+b}{c} = 0';
  const toks = tokenizeLatexTopLevel(eq);
  assert.deepEqual(
    toks.map((t) => t.text),
    ['\\int_{0}^{1}', 'x^{2}', '+', '\\frac{a+b}{c}', '=', '0']
  );

  // Balanced `\left...\right` and extra unary commands stay atomic
  const adv = tokenizeLatexTopLevel('\\mathcal{F}\\left(x+1\\right) + \\ddot{y}');
  assert.deepEqual(
    adv.map((t) => t.text),
    ['\\mathcal{F}', '\\left(x+1\\right)', '+', '\\ddot{y}']
  );

  // Long equation collapses from 20+ letters into 5 clean semantic math chunks (parens stay intact)
  const longEq = '\\Gamma_{ij} \\cdot \\pi^n - \\sum_{i=1}^n meo(\\cdot \\dot{w}) + \\cdot = \\int_x^y gdg \\equiv =';
  const chunks = chunkLatexTerms(longEq);
  assert.deepEqual(
    chunks.map((c) => c.text),
    [
      '\\Gamma_{ij} \\cdot \\pi^n',
      '- \\sum_{i=1}^n meo(\\cdot \\dot{w})',
      '+ \\cdot',
      '= \\int_x^y gdg',
      '\\equiv =',
    ]
  );

  // Neighbor context keeps append bar calm on long equations
  const ctx = extractNeighborContext('a + b + c', '+ d + e');
  assert.deepEqual(ctx, {
    prevSnippet: '+ c',
    prevClipped: true,
    nextSnippet: '+ d',
    nextClipped: true,
  });

  // Splice joiner keeps safe spacing around commands
  assert.equal(joinSpliceLatex('\\alpha', 'x', '+ 1'), '\\alpha x + 1');
  assert.equal(joinContinuationLatex('x+1', '= 0'), 'x+1 = 0');
});

test('orderStrokesSpatially fixes retroactive strokes while preserving fractions, multi-stroke glyphs, and matrices', () => {
  const sA = [[50, 10], [70, 40]];
  const sPlusH = [[95, 25], [125, 25]];
  const sPlusV = [[110, 10], [110, 40]];
  const sB = [[150, 10], [170, 40]];
  const sRetroLeftParen = [[20, 5], [15, 25], [20, 45]];
  const sMidReplacement = [[100, 10], [120, 40]];

  // 1. Normal L->R order is an exact identity no-op (including multi-stroke `+` preserving H before V)
  const normal = [sA, sPlusH, sPlusV, sB];
  assert.deepEqual(orderStrokesSpatially(normal), normal);

  // 2. Retroactive `(` drawn at end snaps cleanly to the front
  assert.deepEqual(orderStrokesSpatially([sA, sB, sRetroLeftParen]), [sRetroLeftParen, sA, sB]);

  // 3. Scribble-erase middle gap + replacement drawn at end snaps back into middle
  assert.deepEqual(orderStrokesSpatially([sA, sB, sMidReplacement]), [sA, sMidReplacement, sB]);

  // 4. Spanning fraction bar bridges numerator + denominator into one cluster (chronological order untouched!)
  const num = [[120, 10], [140, 30]];
  const den = [[110, 60], [150, 80]];
  const bar = [[100, 45], [160, 45]];
  assert.deepEqual(orderStrokesSpatially([num, bar, den]), [num, bar, den]);

  // 5. Multi-row 2x2 matrix bails out and preserves row-major order (never scrambled to column-major!)
  const r1c1 = [[10, 10], [25, 35]];
  const r1c2 = [[60, 10], [75, 35]];
  const r2c1 = [[10, 65], [25, 90]];
  const r2c2 = [[60, 65], [75, 90]];
  const mat = [r1c1, r1c2, r2c1, r2c2];
  assert.deepEqual(orderStrokesSpatially(mat), mat);
});

test('matrix sizing is paired, local to each matrix and identical on preview and commit', () => {
  const m = '\\begin{matrix}1&2\\\\3&4\\end{matrix}';
  for (const [left, right] of [['(', ')'], ['[', ']'], ['\\{', '\\}'], ['|', '|']]) {
    const raw = '(x)+' + left + m + right;
    const sized = '(x)+\\left' + left + m + '\\right' + right;
    for (const showSlots of [true, false]) {
      assert.equal(sanitizeLiveLatex(raw, { showSlots }), sized);
    }
    assert.equal(sanitizeLiveLatex(sized), sized);
  }
  assert.equal(sanitizeLiveLatex('(' + m + ']'), '(' + m + ']');
  assert.equal(sanitizeLiveLatex(m), m);
});

test('validation stops after three usable results and checks each string once', () => {
  const alternatives = ['1', '2', '3', '4', '5', '6'].map(display => ({ display, commit: display }));
  for (const appendPrefix of [null, 'x']) {
    const calls = [];
    const res = adaptRecognitionAlternatives({ alternatives, appendPrefix, isValid(s) {
      calls.push(s);
      return true;
    } });
    assert.deepEqual(res.alternatives.map(a => a.chipDisplay), ['1', '2', '3']);
    assert.equal(calls.length, appendPrefix ? 6 : 3);
  }
  alternatives[1].commit = 'invalid';
  const calls = [];
  const res = adaptRecognitionAlternatives({ alternatives, appendPrefix: 'x', isValid(s) {
    calls.push(s);
    return s !== 'invalid' && s !== 'x 3';
  } });
  assert.deepEqual(res.alternatives.map(a => a.chipDisplay), ['1', '4', '5']);
  assert.equal(new Set(calls).size, calls.length);
  assert.ok(!calls.includes('6'));
});

test('only pointer down needs the shared equation hit test', async (t) => {
  const { ToolRegistry } = await import('../src/tools/toolRegistry.js');
  const calls = [];
  if (!globalThis.Element) {
    globalThis.Element = class {};
    t.after(() => { delete globalThis.Element; });
  }
  const registry = {
    stageEl: { getBoundingClientRect: () => ({ left: 0, top: 0 }) },
    deps: { viewport: { screenToWorld: (x, y) => ({ x, y }) }, hitTestLatex: (x, y) => calls.push([x, y]) },
  };
  for (const type of ['pointerdown', 'pointermove', 'pointerup']) {
    ToolRegistry.prototype._makeToolEvent.call(registry, { type, clientX: 10, clientY: 20 });
  }
  assert.deepEqual(calls, [[10, 20]]);
});

async function inkHarness(t) {
  const { createMathInkTool } = await import('../src/tools/mathInkTool.js');
  const { createEventBus } = await import('../src/core/eventBus.js');
  const { BoardState } = await import('../src/core/state.js');
  const { HistoryManager } = await import('../src/core/history.js');
  const bus = createEventBus();
  const state = new BoardState(bus);
  const history = new HistoryManager(state, () => 'me', bus);
  const noop = () => {};
  const buttons = new Map();
  const el = {
    style: {}, classList: { toggle: noop, add: noop, remove: noop },
    setAttribute: noop, appendChild: noop,
    querySelector: (id) => ({ ...el, addEventListener: (_, fn) => buttons.set(id, fn) }),
    addEventListener: noop,
  };
  const jobs = [];
  let reply;
  const { Worker, document } = globalThis;
  t.after(() => {
    tool.resetForRoom();
    if (Worker) globalThis.Worker = Worker;
    else delete globalThis.Worker;
    if (document) globalThis.document = document;
    else delete globalThis.document;
  });
  globalThis.document = { body: el, createElement: () => el };
  globalThis.Worker = class {
    addEventListener(type, cb) { if (type === 'message') reply = cb; }
    postMessage(job) { if (job.type === 'recognize') jobs.push(job); }
  };
  let ghost, resets = 0, editor;
  const { createBoardActions } = await import('../src/core/actions.js');
  const actions = createBoardActions({ state, history, getClientId: () => 'me' });
  const candidates = [];
  const toasts = [];
  const tool = createMathInkTool({
    bus, state, viewport: { scale: 1 }, stripRootEl: el,
    renderer: { setLocalInkDraft: (items) => { ghost = items; } },
    latexOverlay: { getAllLatexBounds: () => candidates, setContinuationId: noop,
      measureNaturalSize: () => ({ w: 20, h: 20 }), flashCommitted: noop },
    getClientId: () => 'me', getColor: () => 'black', getSize: () => 2,
    getTheme: () => 'light', getKatex: noop, onToast: msg => toasts.push(msg), onLatexDraft: noop,
    onResetView: () => resets++, onUndoBoard: () => history.undo(),
    onCommitLatex: actions.commitLatex,
    onOpenLatexEditor(payload, save) { editor = { payload, save }; },
  });
  function draw() {
    tool.onPointerDown({ sx: 0, sy: 0, wx: 0, wy: 0, pressure: 1, originalEvent: { pointerType: 'mouse' } });
    tool.onPointerMove({ sx: 20, sy: 20, wx: 20, wy: 20, pressure: 1 });
    tool.onPointerUp();
  }
  async function finish(content) {
    reply({ data: { type: 'result', reqId: jobs.at(-1).reqId,
      alternatives: [{ raw: content, display: content, commit: content }] } });
    await new Promise(resolve => setImmediate(resolve));
  }
  tool.onActivate();
  return { bus, state, history, tool, buttons, jobs, candidates, toasts, draw, finish,
    get editor() { return editor; }, get ghost() { return ghost; }, get resets() { return resets; } };
}

test('starting Math Ink by touch shows no popup', async (t) => {
  const { tool, toasts } = await inkHarness(t);
  tool.onPointerDown({ sx: 0, sy: 0, wx: 0, wy: 0, pressure: 1, originalEvent: { pointerType: 'touch' } });
  assert.deepEqual(toasts, []);
});

test('tool exit shares pending inference, redo clears restored ink, and room changes cancel placement', async (t) => {
  const h = await inkHarness(t);
  const { bus, state, history, tool, buttons, jobs, draw, finish } = h;
  buttons.get('#ink-zoom-reset')();
  assert.equal(h.resets, 1);
  draw();
  tool.onDeactivate('pen');
  bus.emit('tool:change', { toolId: 'pen' });
  assert.equal(jobs.length, 1);
  await finish('x');
  assert.equal(state.getAllActive().at(-1).content, 'x');
  assert.equal(h.ghost, null);

  tool.onActivate();
  draw();
  const placing = tool.commitCurrent();
  await finish('y');
  assert.equal(await placing, true);
  assert.equal(tool.undoLastInkStroke(), true);
  assert.equal(h.ghost.length, 1);
  assert.equal(history.redo(), true);
  assert.equal(h.ghost, null);
  assert.equal(await tool.commitCurrent(), false);
  assert.equal(history.undoStack.length, 2);

  // A late response for stroke one must never place an incomplete equation.
  draw();
  const first = tool.commitCurrent();
  draw();
  tool.onDeactivate('pen');
  await finish('a');
  assert.equal(await first, false);
  assert.equal(history.undoStack.length, 2);
  assert.equal(jobs.at(-1).strokes.length, 2);
  await finish('ab');
  assert.equal(state.getAllActive().at(-1).content, 'ab');
  assert.equal(history.undoStack.length, 3);

  tool.onActivate();
  draw();
  tool.onDeactivate('pan');
  assert.equal(tool.hasActiveInk(), true);
  bus.emit('tool:change', { toolId: 'pen' });
  tool.resetForRoom();
  await finish('z');
  assert.equal(history.undoStack.length, 3);
});

function addTarget(h, mode = 'math') {
  const item = h.state.upsertLocal({ id: 'target', type: 'latex', x: -80, y: -20,
    mode, content: mode === 'mixed' ? 'My notes' : 'x', scale: 1, color: 'ink' }, 'me');
  h.candidates.push({ id: item.id, item, bounds: { minX: -80, maxX: 0, minY: -20, maxY: 20 } });
  return item;
}

test('Edit waits for recognition, preserves ink on cancel and saves against the current equation', async t => {
  const h = await inkHarness(t);
  const item = addTarget(h);
  h.draw();
  const edit = h.buttons.get('#ink-edit');
  edit();
  assert.equal(h.editor, undefined);
  await h.finish('+5');
  assert.equal(h.editor.payload.id, null);
  assert.equal(h.editor.payload.content, 'x +5');
  assert.equal(h.tool.hasActiveInk(), true);
  // Closing without saving leaves both the ink and original item intact.
  edit();
  assert.equal(h.jobs.length, 1);
  assert.equal(h.state.get(item.id).content, 'x');
  h.state.applyRemoteItems([{ ...item, x: 444, scale: 2, color: 'red', updatedAt: item.updatedAt + 1 }]);
  h.editor.save({ ...h.editor.payload, content: 'x+6' });
  const saved = h.state.get(item.id);
  assert.deepEqual([saved.content, saved.x, saved.scale, saved.color], ['x+6', 444, 2, 'red']);
  assert.equal(h.ghost, null);
});

test('failed recognition cannot open a blank editor over an append target', async t => {
  const h = await inkHarness(t);
  const item = addTarget(h);
  h.draw();
  h.buttons.get('#ink-edit')();
  await h.finish('');
  assert.equal(h.editor, undefined);
  assert.equal(h.tool.hasActiveInk(), true);
  assert.equal(h.state.get(item.id).content, 'x');
});

test('ink beside a text note creates a separate equation', async t => {
  const h = await inkHarness(t);
  const note = addTarget(h, 'mixed');
  h.draw();
  const pending = h.tool.commitCurrent();
  await h.finish('+5');
  assert.ok(await pending);
  assert.equal(h.state.getAllActive().length, 2);
  assert.deepEqual(h.state.get(note.id), note);
});

test('appending preserves a peer move, resize and recolor during recognition', async t => {
  const h = await inkHarness(t);
  const item = addTarget(h);
  h.draw();
  const pending = h.tool.commitCurrent();
  h.state.applyRemoteItems([{ ...item, x: 444, y: 90, scale: 2, color: 'red', updatedAt: item.updatedAt + 1 }]);
  await h.finish('+5');
  assert.ok(await pending);
  const saved = h.state.get(item.id);
  assert.deepEqual([saved.content, saved.x, saved.y, saved.scale, saved.color], ['x +5', 444, 90, 2, 'red']);
});

test('Undo after an editor save cannot restore the previous equation as ink', async t => {
  const h = await inkHarness(t);
  h.draw();
  const placed = h.tool.commitCurrent();
  await h.finish('x');
  assert.ok(await placed);
  h.draw();
  h.buttons.get('#ink-edit')();
  await h.finish('y');
  h.editor.save({ ...h.editor.payload, content: 'Y' });
  assert.equal(h.tool.undoLastInkStroke(), false);
  assert.ok(h.history.undo());
  assert.equal(h.ghost, null);
  assert.equal(await h.tool.commitCurrent(), false);
  assert.deepEqual(h.state.getAllActive().map(item => item.content), ['x']);
});

test('editing an existing equation keeps a concurrent move and resize', async t => {
  const h = await inkHarness(t);
  const { LatexEditorUI } = await import('../src/ui/latexEditor.js');
  const { createBoardActions } = await import('../src/core/actions.js');
  const actions = createBoardActions({ state: h.state, history: h.history, getClientId: () => 'me' });
  const item = addTarget(h);
  const session = { id: item.id, wx: item.x, wy: item.y, scale: 1, content: 'x', mode: 'math', color: 'ink' };
  h.state.applyRemoteItems([{ ...item, x: 400, y: 500, scale: 2, updatedAt: item.updatedAt + 1, updatedBy: 'peer' }]);
  LatexEditorUI.prototype.commit.call({
    _open: true, _session: session, _textarea: { value: 'x+5' }, _onSave: actions.commitLatex, close() {},
  });
  const saved = h.state.get(item.id);
  assert.deepEqual([saved.content, saved.x, saved.y, saved.scale], ['x+5', 400, 500, 2]);
});

test('double-tap cleanup removes only a dot made by the first tap', async t => {
  const h = await inkHarness(t);
  function tap(x, latexId) {
    h.tool.onPointerDown({ sx: x, sy: 20, wx: x, wy: 20, pressure: 1, latexId, originalEvent: { pointerType: 'pen' } });
    h.tool.onPointerUp();
  }
  h.draw();
  tap(25);
  const decimal = h.ghost[1].id;
  await new Promise(resolve => setTimeout(resolve, 130));
  await h.finish('3.');
  tap(500, 'distant');
  assert.equal(h.ghost.length, 2);
  h.tool.cancelTapDot();
  assert.equal(h.ghost[1]?.id, decimal);
  tap(30, 'nearby');
  assert.equal(h.ghost.length, 3);
  h.tool.cancelTapDot();
  assert.equal(h.ghost.length, 2);
  assert.equal(h.ghost[1].id, decimal);
});

test('Undo and Redo work with Hebrew keys and respect swapped Y/Z layouts', async t => {
  const h = await inkHarness(t);
  const { ToolRegistry } = await import('../src/tools/toolRegistry.js');
  const calls = [];
  const history = { undo: () => calls.push('undo'), redo: () => calls.push('redo') };
  const registry = { deps: { history, isModalOrEditorOpen: () => false }, getActiveTool: () => h.tool };
  function press(key, code, shiftKey = false) {
    ToolRegistry.prototype._onKeyDown.call(registry, { key, code, ctrlKey: true, shiftKey, preventDefault() {} });
  }
  h.draw();
  press('ז', 'KeyZ');
  assert.equal(h.tool.hasActiveInk(), false);
  assert.deepEqual(calls, []);
  press('ז', 'KeyZ');
  press('ז', 'KeyZ', true);
  press('ט', 'KeyY');
  press('y', 'KeyZ');
  press('z', 'KeyY');
  assert.deepEqual(calls, ['undo', 'redo', 'redo', 'redo', 'undo']);
});

test('Escape handled by the editor leaves the draft intact, board Escape still clears it', async t => {
  const h = await inkHarness(t);
  const { ToolRegistry } = await import('../src/tools/toolRegistry.js');
  const registry = { deps: { isModalOrEditorOpen: () => false }, getActiveTool: () => h.tool };
  h.draw();
  ToolRegistry.prototype._onKeyDown.call(registry, { key: 'Escape', defaultPrevented: true });
  assert.equal(h.tool.hasActiveInk(), true);
  ToolRegistry.prototype._onKeyDown.call(registry, { key: 'Escape', defaultPrevented: false });
  assert.equal(h.tool.hasActiveInk(), false);
});

test('model catalog entries have valid assets and supported runtimes', async () => {
  assert.ok(INK_MODELS.length >= 1);
  assert.equal(resolveInkModelId('nonexistent-model'), DEFAULT_INK_MODEL_ID);
  assert.equal(formatModelSize(3018648), '2.9 MB');
  assert.equal(formatModelSize(512 * 1024), '512 KB');

  for (const entry of INK_MODELS) {
    assert.ok(SUPPORTED_ARCH_TYPES.includes(entry.archType), `Unsupported archType ${entry.archType}`);
    const manifestPath = path.resolve('src/ink', entry.manifestPath);
    const weightsPath = path.resolve('src/ink', entry.weightsPath);
    assert.ok(fs.existsSync(manifestPath), `Missing manifest for ${entry.id}: ${manifestPath}`);
    assert.ok(fs.existsSync(weightsPath), `Missing weights for ${entry.id}: ${weightsPath}`);

    const runtime = await loadRuntimeForArch(entry.archType);
    assert.equal(runtime.ARCH_TYPE, entry.archType);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const rawBuf = fs.readFileSync(weightsPath);
    const arrayBuffer = rawBuf.buffer.slice(rawBuf.byteOffset, rawBuf.byteOffset + rawBuf.byteLength);
    const parsed = runtime.parseModel(arrayBuffer, manifest);
    const res = runtime.recognize(parsed, [[[0, 0], [30, 0]], [[0, 10], [30, 10]]], { beamWidth: 4 });
    assert.ok(res.ranked.length >= 1 && res.pointCount > 0);
  }

  await assert.rejects(() => loadRuntimeForArch('UnknownFutureArch'), /Unsupported Math Ink model architecture/);
});

test('MathInkRecognizer.setModel stays strictly lazy when idle and propagates modelId on preload/recognize', (t) => {
  let spawned = 0;
  const posted = [];
  const statuses = [];
  const { Worker } = globalThis;
  t.after(() => {
    if (Worker) globalThis.Worker = Worker;
    else delete globalThis.Worker;
  });
  globalThis.Worker = class {
    constructor() {
      spawned++;
    }
    addEventListener() {}
    postMessage(msg) {
      posted.push(msg);
    }
    terminate() {}
  };

  const rec = new MathInkRecognizer({
    modelId: DEFAULT_INK_MODEL_ID,
    onStatus: (s) => statuses.push(s),
  });

  // Changing or re-setting model while idle without preload must spawn ZERO workers.
  assert.equal(rec.getModelId(), DEFAULT_INK_MODEL_ID);
  assert.equal(rec.setModel(DEFAULT_INK_MODEL_ID, { preload: false }), false);
  rec._modelId = 'other-model-id';
  assert.equal(rec.setModel(DEFAULT_INK_MODEL_ID, { preload: false }), true);
  assert.equal(spawned, 0);
  assert.equal(posted.length, 0);

  // Explicit preload spawns Worker once and sends modelId.
  rec.preload();
  assert.equal(spawned, 1);
  assert.deepEqual(posted[0], { type: 'preload', modelId: DEFAULT_INK_MODEL_ID });
  assert.equal(getInkModel(rec.getModelId()).id, DEFAULT_INK_MODEL_ID);

  // Force-simulating a distinct model ID switch after Worker exists posts setModel cleanly.
  rec._modelId = 'other-model-id';
  assert.equal(rec.setModel(DEFAULT_INK_MODEL_ID, { preload: true }), true);
  assert.equal(spawned, 1);
  assert.deepEqual(posted[1], { type: 'setModel', modelId: DEFAULT_INK_MODEL_ID, preload: true });
  rec.destroy();
});
