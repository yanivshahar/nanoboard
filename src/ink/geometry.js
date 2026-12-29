/**
 * Pure, DOM-free spatial geometry helpers for Math Ink:
 * - Stroke bounding boxes & character height estimation
 * - Auto-commit lane detection (with flat-stroke & aligned-limit safeguards)
 * - Drawn-ink → committed KaTeX scale & anchor matching
 * - Non-oscillating continuation hit-testing (hysteresis strictly tighter than auto-commit)
 * - Scale-invariant scribble-through erase detection
 */

import { round2 } from '../core/id.js';

/**
 * Compute bounding box of a single raw stroke `Array<[x, y]>`.
 * @param {Array<[number, number]>} pts
 * @returns {{ minX: number, minY: number, maxX: number, maxY: number, w: number, h: number }}
 */
export function computeStrokeBounds(pts) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < pts.length; i++) {
    const x = pts[i][0];
    const y = pts[i][1];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY };
}

/**
 * Compute union bounding box across a list of raw strokes.
 * @param {Array<Array<[number, number]>>} strokes
 * @returns {{ minX: number, minY: number, maxX: number, maxY: number, w: number, h: number } | null}
 */
export function computeStrokesBounds(strokes) {
  if (!strokes || strokes.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < strokes.length; i++) {
    const pts = strokes[i];
    if (!pts) continue;
    for (let j = 0; j < pts.length; j++) {
      const x = pts[j][0];
      const y = pts[j][1];
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  if (!Number.isFinite(minX)) return null;
  return { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY };
}

/**
 * Estimate typical character height (world units) for a set of strokes,
 * clamped to sane screen-relative bounds across zoom levels.
 * @param {Array<Array<[number, number]>>} strokes
 * @param {number} [viewportScale=1]
 * @returns {{ bounds: { minX: number, minY: number, maxX: number, maxY: number, w: number, h: number }, charH: number } | null}
 */
export function estimateStrokeMetrics(strokes, viewportScale = 1) {
  if (!strokes || strokes.length === 0) return null;
  const scale = Math.max(0.15, viewportScale || 1);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const tallHeights = [];

  for (let i = 0; i < strokes.length; i++) {
    const s = strokes[i];
    if (!s || s.length === 0) continue;
    const b = computeStrokeBounds(s);
    if (b.minX < minX) minX = b.minX;
    if (b.minY < minY) minY = b.minY;
    if (b.maxX > maxX) maxX = b.maxX;
    if (b.maxY > maxY) maxY = b.maxY;
    if (b.h > 0 && b.h >= 0.25 * b.w) {
      tallHeights.push(b.h);
    }
  }

  if (!Number.isFinite(minX)) return null;

  let charH;
  if (tallHeights.length >= 2) {
    tallHeights.sort((a, b) => a - b);
    const mid = tallHeights.length >> 1;
    charH =
      tallHeights.length % 2 === 1
        ? tallHeights[mid]
        : 0.5 * (tallHeights[mid - 1] + tallHeights[mid]);
  } else {
    charH = Math.max(maxY - minY, 28 / scale);
  }
  charH = Math.max(24 / scale, Math.min(110 / scale, charH));

  return {
    bounds: { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY },
    charH,
  };
}

/**
 * Determine whether a new stroke starting at `[wx, wy]` lands clearly outside the
 * current equation lane (e.g., starting a new line below or jumping to a distant spot),
 * signaling that the current equation should auto-commit onto the board.
 *
 * Safeguards:
 * - Never auto-commits off a lone flat stroke (e.g. drawing a wide fraction bar `-` first).
 * - Relaxes vertical margin (`2.6h` below / `2.4h` above) when horizontally aligned with the
 *   expression so wide `\frac` numerators/denominators and `\lim_{x \to 0}` limits stay attached.
 *
 * @param {[number, number]} startPt
 * @param {Array<Array<[number, number]>>} existingStrokes
 * @param {number} [viewportScale=1]
 * @returns {boolean}
 */
export function shouldAutoCommitNewStroke(startPt, existingStrokes, viewportScale = 1) {
  if (!startPt || !existingStrokes || existingStrokes.length === 0) return false;
  const metrics = estimateStrokeMetrics(existingStrokes, viewportScale);
  if (!metrics) return false;

  const { bounds, charH } = metrics;
  const { minX, minY, maxX, maxY, w, h } = bounds;

  // Drawing a wide fraction bar first (`-`) must not auto-commit before numerator/denominator
  if (existingStrokes.length === 1 && w > 0 && h < 0.3 * w) {
    return false;
  }

  const [wx, wy] = startPt;
  const horizAligned = wx >= minX - charH && wx <= maxX + charH;

  // Classic new-line carriage return starts near the left edge of a multi-symbol expression:
  // distinguish a carriage return (`wx` near `minX` on a wide line) from a stacked denominator/limit.
  const isWideLine = w >= 2.2 * charH;
  const isLeftReturn = isWideLine && wx <= minX + 0.9 * charH;

  const belowMargin = horizAligned && !isLeftReturn ? 2.4 * charH : 1.6 * charH;
  const aboveMargin = horizAligned && !isLeftReturn ? 2.2 * charH : 1.8 * charH;

  if (wy > maxY + belowMargin) return true;
  if (wy < minY - aboveMargin) return true;
  if (wx > maxX + 3.8 * charH) return true;
  if (wx < minX - 2.5 * charH) return true;
  return false;
}

/**
 * Compute committed LaTeX `scale` and world anchor `(wx, wy)` so the rendered KaTeX
 * matches the drawn ink size and sits cleanly over the user's strokes (accounting for
 * `.latex-node` padding and flat-symbol edge cases like `-` or `=`).
 *
 * @param {{
 *   inkBounds: { minX: number, minY: number, maxX: number, maxY: number, w?: number, h?: number },
 *   naturalSize: { contentWidth: number, contentHeight: number, nodeHeight: number, padX?: number, padY?: number } | null,
 *   viewportScale?: number,
 *   minScale?: number,
 *   maxScale?: number,
 * }} params
 * @returns {{ scale: number, wx: number, wy: number }}
 */
export function computeCommittedPlacement({
  inkBounds,
  naturalSize,
  viewportScale = 1,
  minScale = 0.4,
  maxScale = 4.0,
}) {
  const vScale = Math.max(0.15, viewportScale || 1);
  const inkW = Math.max(0, inkBounds.maxX - inkBounds.minX);
  const inkH = Math.max(0, inkBounds.maxY - inkBounds.minY);
  const padX = naturalSize?.padX ?? 10;
  const padY = naturalSize?.padY ?? 6;
  const contentW = Math.max(12, naturalSize?.contentWidth ?? 28);
  const contentH = Math.max(14, naturalSize?.contentHeight ?? 24);
  const nodeH = Math.max(contentH + padY * 2, naturalSize?.nodeHeight ?? contentH + padY * 2);

  let rawScale;
  if (inkH < 8 / vScale && inkW < 8 / vScale) {
    // Tiny stray mark/dot: default to comfortable zoom-matched size
    rawScale = 1 / vScale;
  } else if (inkH < 0.28 * inkW) {
    // Flat symbol (`-`, `=`, `\to`): match horizontal width instead of tiny height
    rawScale = inkW / contentW;
  } else {
    const sH = inkH / contentH;
    const sW = inkW / contentW;
    // Prevent skinny tall glitches (e.g. a lone tall `|`) from exploding horizontally
    rawScale = Math.min(sH, 1.35 * sW);
  }

  const clamped = Math.min(maxScale, Math.max(minScale, rawScale));
  const scale = round2(clamped);

  // Align left ink edge (compensating for `.latex-node` left padding) and vertical midpoint
  const inkCenterY = (inkBounds.minY + inkBounds.maxY) * 0.5;
  const wx = round2(inkBounds.minX - padX * scale);
  const wy = round2(inkCenterY - nodeH * 0.5 * scale);

  return { scale, wx, wy };
}

/**
 * Find an existing committed LaTeX node whose right edge a new idle stroke at `startPt`
 * should append to (chunk-scoped continuation — committed math stays solid & locked).
 *
 * Hysteresis invariant: continuation margins (`R <= 2.2h`, `V <= 0.55h`) are strictly tighter
 * than `shouldAutoCommitNewStroke` (`R > 3.8h`, `V > 1.6h`) so an equation can never oscillate
 * between auto-committing and immediately re-attaching.
 *
 * @param {[number, number]} startPt
 * @param {Array<{
 *   id: string,
 *   bounds: { minX: number, minY: number, maxX: number, maxY: number },
 *   scale?: number,
 * }>} candidates
 * @param {number} [viewportScale=1]
 * @returns {{ id: string, mode: 'append' } | null}
 */
export function findContinuationTarget(startPt, candidates, viewportScale = 1) {
  if (!startPt || !candidates || candidates.length === 0) return null;
  const vScale = Math.max(0.15, viewportScale || 1);
  const [wx, wy] = startPt;

  let best = null;
  let bestDistSq = Infinity;

  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    const b = c.bounds;
    if (!b) continue;
    const nodeH = Math.max(1, b.maxY - b.minY);
    const charH = Math.max(22 / vScale, Math.min(90 / vScale, nodeH * 0.7));

    // Strictly right-edge baseline append lane (never explodes body strokes)
    const inAppend =
      wx >= b.maxX - 0.25 * charH &&
      wx <= b.maxX + 2.2 * charH &&
      wy >= b.minY - 0.55 * charH &&
      wy <= b.maxY + 0.55 * charH;
    if (!inAppend) continue;

    const centerY = (b.minY + b.maxY) * 0.5;
    const dx = wx - b.maxX;
    const dy = wy - centerY;
    const distSq = dx * dx + dy * dy;

    if (distSq < bestDistSq) {
      bestDistSq = distSq;
      best = { id: c.id, mode: 'append' };
    }
  }

  return best;
}

/**
 * Map a horizontal tap coordinate on a committed `.latex-node` to the closest semantic chunk,
 * weighted by each chunk's source character span so wide vs narrow terms map accurately.
 * @param {number} tapWx
 * @param {{ minX: number, maxX: number }} bounds
 * @param {Array<{ text: string, start: number, end: number }>} chunks
 * @param {number} [totalLen]
 * @returns {number}
 */
export function pickChunkIndexForTap(tapWx, bounds, chunks, totalLen) {
  if (!bounds || !chunks || chunks.length <= 1) return 0;
  const width = Math.max(1, bounds.maxX - bounds.minX);
  const ratio = Math.max(0, Math.min(0.9999, (tapWx - bounds.minX) / width));
  const span = Math.max(1, totalLen || chunks[chunks.length - 1].end || 1);
  const targetChar = ratio * span;

  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < chunks.length; i++) {
    const mid = (chunks[i].start + chunks[i].end) * 0.5;
    if (targetChar >= chunks[i].start && targetChar <= chunks[i].end) return i;
    const d = Math.abs(targetChar - mid);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  return bestIdx;
}

/**
 * Determine whether a drag starting at `startPt` is far enough outside an inspected equation
 * to escape Inspect mode into a brand-new equation (instead of rewriting the selected chunk).
 * Generous vertical margin (`4h` below) keeps comfortable below-equation handwriting working.
 *
 * @param {[number, number]} startPt
 * @param {{ minX: number, minY: number, maxX: number, maxY: number }} bounds
 * @param {number} [viewportScale=1]
 * @returns {boolean}
 */
export function isFarOutsideInspectedNode(startPt, bounds, viewportScale = 1) {
  if (!startPt || !bounds) return false;
  const vScale = Math.max(0.15, viewportScale || 1);
  const h = Math.max(26 / vScale, Math.min(95 / vScale, (bounds.maxY - bounds.minY) * 0.7));
  const [wx, wy] = startPt;
  if (wy > bounds.maxY + 4.2 * h) return true;
  if (wy < bounds.minY - 3.5 * h) return true;
  if (wx > bounds.maxX + 6.0 * h) return true;
  if (wx < bounds.minX - 4.0 * h) return true;
  return false;
}

/**
 * Guarded Disjoint X-Cluster Spatial Stroke Ordering for CTC inference:
 * - Merges strokes whose `[minX, maxX]` X-intervals overlap transitively into X-clusters.
 * - Preserves exact chronological draw order INSIDE each cluster (protects `\frac`, `\sqrt`,
 *   `\sum_i^n`, `\int_a^b`, and multi-stroke letters like `t`, `+`, `=`, `x`, `\pi`).
 * - Sorts disjoint clusters left-to-right so retroactive `(`, late `\dot` over an earlier
 *   letter, or a replacement written into a scribbled-out middle gap align monotonically for CTC.
 * - Multi-row matrix bail-out: if strokes form >= 2 vertically disjoint horizontal bands with
 *   no wide horizontal fraction bar bridging them, returns original chronological order untouched.
 * - Identity no-op on normal left-to-right writing.
 *
 * @param {Array<Array<[number, number]>>} strokes
 * @returns {Array<Array<[number, number]>>}
 */
export function orderStrokesSpatially(strokes) {
  if (!strokes || strokes.length <= 1) return strokes || [];

  const meta = [];
  for (let i = 0; i < strokes.length; i++) {
    const pts = strokes[i];
    if (!pts || pts.length === 0) continue;
    const b = computeStrokeBounds(pts);
    meta.push({ idx: i, pts, minX: b.minX, maxX: b.maxX, minY: b.minY, maxY: b.maxY, w: b.w, h: b.h });
  }
  if (meta.length <= 1) return strokes;

  // 1. Multi-row matrix bail-out: detect >= 2 vertically disjoint rows of non-dot glyphs without a spanning bar
  const maxDim = Math.max(...meta.map((m) => Math.max(m.w, m.h)), 1);
  const dotCutoff = Math.max(4, maxDim * 0.14);
  const ySorted = meta.slice().sort((a, b) => a.minY - b.minY);
  const yBands = [];
  for (const m of ySorted) {
    const isRealGlyph = Math.max(m.w, m.h) > dotCutoff;
    const isWideFlat = m.w > dotCutoff * 2 && m.h < 0.25 * m.w;
    const last = yBands[yBands.length - 1];
    if (!last || m.minY > last.maxY) {
      yBands.push({
        minY: m.minY,
        maxY: m.maxY,
        glyphCount: isRealGlyph ? 1 : 0,
        hasWideFlat: isWideFlat,
      });
    } else {
      if (m.maxY > last.maxY) last.maxY = m.maxY;
      if (isRealGlyph) last.glyphCount++;
      if (isWideFlat) last.hasWideFlat = true;
    }
  }
  const hasSpanningBar = yBands.some((b) => b.hasWideFlat);
  const multiRowBands = yBands.filter((b) => b.glyphCount >= 2);
  if (multiRowBands.length >= 2 && !hasSpanningBar) {
    return strokes;
  }

  // 2. Sweep-line merge of overlapping [minX, maxX] intervals into disjoint X-clusters
  const xSorted = meta.slice().sort((a, b) => a.minX - b.minX || a.idx - b.idx);
  const clusters = [];
  for (const m of xSorted) {
    const last = clusters[clusters.length - 1];
    if (!last || m.minX > last.maxX) {
      clusters.push({ minX: m.minX, maxX: m.maxX, items: [m] });
    } else {
      if (m.maxX > last.maxX) last.maxX = m.maxX;
      last.items.push(m);
    }
  }

  // 3. Emit clusters left-to-right, preserving exact chronological order inside each cluster
  const ordered = [];
  for (const c of clusters) {
    c.items.sort((a, b) => a.idx - b.idx);
    for (const m of c.items) {
      ordered.push(m.pts);
    }
  }
  return ordered;
}

/**
 * Affine-transform cached raw strokes if the committed LaTeX node was dragged or scaled
 * between commit and re-hydration.
 *
 * @param {Array<Array<[number, number]>>} strokes
 * @param {{ x: number, y: number, scale: number }} from
 * @param {{ x: number, y: number, scale: number }} to
 * @returns {Array<Array<[number, number]>>}
 */
export function transformCachedStrokes(strokes, from, to) {
  const fromScale = from.scale > 0 ? from.scale : 1;
  const toScale = to.scale > 0 ? to.scale : 1;
  const sRatio = toScale / fromScale;
  const samePos = Math.abs(to.x - from.x) < 1e-3 && Math.abs(to.y - from.y) < 1e-3;
  const sameScale = Math.abs(sRatio - 1) < 1e-3;

  if (samePos && sameScale) {
    return strokes.map((pts) => pts.map(([x, y]) => [x, y]));
  }

  return strokes.map((pts) =>
    pts.map(([x, y]) => [
      round2(to.x + (x - from.x) * sRatio),
      round2(to.y + (y - from.y) * sRatio),
    ])
  );
}

/**
 * Heuristic scribble-through erase detector (scale-invariant across zoom levels):
 * Detects a fast back-and-forth scratch-out stroke (>= 3 sharp horizontal X reversals
 * and total path length >= 2.6x its bounding width) overlapping one or more existing strokes.
 *
 * Returns indices of overlapped strokes to erase, or `null` if this is a normal math stroke.
 *
 * @param {Array<[number, number]>} candidate
 * @param {Array<Array<[number, number]>>} existingStrokes
 * @param {number} [viewportScale=1]
 * @returns {number[] | null}
 */
export function detectScribbleErase(candidate, existingStrokes, viewportScale = 1) {
  if (!candidate || candidate.length < 10 || existingStrokes.length === 0) return null;

  const cb = computeStrokeBounds(candidate);
  const scale = Math.max(0.15, viewportScale || 1);
  // Require at least ~18 screen pixels wide (so zoomed-in 300% small strokes still erase cleanly)
  const minWidthWorld = 18 / scale;
  if (cb.w < minWidthWorld) return null;

  let pathLen = 0;
  let reversals = 0;
  let lastDir = 0;
  const minStepX = Math.max(4 / scale, cb.w * 0.12);
  let accumDx = 0;

  for (let i = 1; i < candidate.length; i++) {
    const dx = candidate[i][0] - candidate[i - 1][0];
    const dy = candidate[i][1] - candidate[i - 1][1];
    pathLen += Math.hypot(dx, dy);
    accumDx += dx;
    if (Math.abs(accumDx) >= minStepX) {
      const dir = accumDx > 0 ? 1 : -1;
      if (lastDir !== 0 && dir !== lastDir) {
        reversals++;
      }
      lastDir = dir;
      accumDx = 0;
    }
  }

  // Must zig-zag horizontally at least 3 times and travel >= 2.6x its width
  if (reversals < 3 || pathLen < cb.w * 2.6) return null;

  const tinyThreshold = 12 / scale;
  const hitIndices = [];
  for (let i = 0; i < existingStrokes.length; i++) {
    const eb = computeStrokeBounds(existingStrokes[i]);
    const overlapX = Math.max(0, Math.min(cb.maxX, eb.maxX) - Math.max(cb.minX, eb.minX));
    const overlapY = Math.max(0, Math.min(cb.maxY, eb.maxY) - Math.max(cb.minY, eb.minY));
    const ew = Math.max(1e-3, eb.w);
    const eh = Math.max(1e-3, eb.h);
    if (
      (overlapX * overlapY) / (ew * eh) >= 0.25 ||
      (overlapX > 0 && overlapY > 0 && eb.w < tinyThreshold && eb.h < tinyThreshold)
    ) {
      hitIndices.push(i);
    }
  }

  return hitIndices.length > 0 ? hitIndices : null;
}
