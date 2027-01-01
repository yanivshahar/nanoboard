/**
 * Online stroke normalization and 8-channel feature extraction.
 * Exact numerical mirror of `nanoboard_ink/features.py` so browser inference
 * matches PyTorch training features bit-for-bit.
 */

export const DEFAULT_FEATURE_CONFIG = Object.freeze({
  resample_spacing: 0.12,
  dot_arc_threshold: 0.06,
  dedup_epsilon: 1e-6,
  tall_stroke_aspect_ratio: 0.25,
  min_scale_floor: 1e-3,
  delta_clip: 8.0,
  max_points: 512,
  channels: 8,
});

/**
 * Exact NumPy-compatible median for a non-empty numeric array.
 * @param {number[]} values
 * @returns {number}
 */
function median(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  if (sorted.length % 2 === 1) return sorted[mid];
  return 0.5 * (sorted[mid - 1] + sorted[mid]);
}

/**
 * Remove non-finite rows and consecutive near-duplicate points while preserving 1-point dots.
 * @param {Array<[number, number]>} stroke
 * @param {number} dedupEpsilon
 * @returns {Float64Array} Flat [x0, y0, x1, y1, ...] array
 */
export function cleanStroke(stroke, dedupEpsilon) {
  if (!stroke || stroke.length === 0) return new Float64Array(0);
  const finite = [];
  for (let i = 0; i < stroke.length; i++) {
    const pt = stroke[i];
    if (!pt || pt.length < 2) continue;
    const x = Number(pt[0]);
    const y = Number(pt[1]);
    if (Number.isFinite(x) && Number.isFinite(y)) {
      finite.push(x, y);
    }
  }
  const n = finite.length >> 1;
  if (n === 0) return new Float64Array(0);
  if (n === 1) return Float64Array.from(finite);

  const epsSq = dedupEpsilon * dedupEpsilon;
  const kept = [finite[0], finite[1]];
  for (let i = 1; i < n; i++) {
    const px = finite[(i - 1) * 2];
    const py = finite[(i - 1) * 2 + 1];
    const cx = finite[i * 2];
    const cy = finite[i * 2 + 1];
    const dx = cx - px;
    const dy = cy - py;
    if (dx * dx + dy * dy >= epsSq) {
      kept.push(cx, cy);
    }
  }
  return Float64Array.from(kept);
}

/**
 * Compute aspect-preserving `(minX, medianY, scale)` matching Python `compute_robust_scale`.
 * @param {Float64Array[]} cleanedStrokes
 * @param {typeof DEFAULT_FEATURE_CONFIG} cfg
 * @param {number | null} [fallbackNominalScale=null]
 */
export function computeRobustScale(cleanedStrokes, cfg, fallbackNominalScale = null) {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  const allY = [];

  const tallHeights = [];
  for (let s = 0; s < cleanedStrokes.length; s++) {
    const arr = cleanedStrokes[s];
    const n = arr.length >> 1;
    let sMinX = Infinity;
    let sMaxX = -Infinity;
    let sMinY = Infinity;
    let sMaxY = -Infinity;

    for (let i = 0; i < n; i++) {
      const x = arr[i * 2];
      const y = arr[i * 2 + 1];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (x < sMinX) sMinX = x;
      if (x > sMaxX) sMaxX = x;
      if (y < sMinY) sMinY = y;
      if (y > sMaxY) sMaxY = y;
      allY.push(y);
    }

    if (n >= 2) {
      const sw = sMaxX - sMinX;
      const sh = sMaxY - sMinY;
      if (sh > 0 && sh >= cfg.tall_stroke_aspect_ratio * sw) {
        tallHeights.push(sh);
      }
    }
  }

  const medianY = median(allY);
  const globalW = maxX - minX;
  const globalH = maxY - minY;

  let scale;
  if (tallHeights.length >= 2) {
    scale = Math.max(median(tallHeights), 0.25 * globalH);
  } else {
    scale = Math.max(globalH, 0.25 * globalW);
  }

  if (scale < cfg.min_scale_floor) {
    scale = fallbackNominalScale != null ? fallbackNominalScale : cfg.min_scale_floor;
    scale = Math.max(scale, cfg.min_scale_floor);
  }

  return { minX, medianY, scale };
}

/**
 * Resample one normalized flat `[x0, y0, ...]` stroke at uniform arc-length spacing.
 * @param {Float64Array} pts
 * @param {typeof DEFAULT_FEATURE_CONFIG} cfg
 * @returns {Float64Array}
 */
export function resampleStrokeByArclength(pts, cfg) {
  const n = pts.length >> 1;
  if (n === 0) return new Float64Array(0);
  if (n === 1) return Float64Array.from(pts);

  const cumLen = new Float64Array(n);
  cumLen[0] = 0;
  for (let i = 1; i < n; i++) {
    const dx = pts[i * 2] - pts[(i - 1) * 2];
    const dy = pts[i * 2 + 1] - pts[(i - 1) * 2 + 1];
    cumLen[i] = cumLen[i - 1] + Math.hypot(dx, dy);
  }

  const totalLen = cumLen[n - 1];
  if (totalLen < cfg.dot_arc_threshold) {
    let sx = 0;
    let sy = 0;
    for (let i = 0; i < n; i++) {
      sx += pts[i * 2];
      sy += pts[i * 2 + 1];
    }
    return Float64Array.from([sx / n, sy / n]);
  }

  const numSteps = Math.max(1, Math.ceil(totalLen / cfg.resample_spacing));
  const out = new Float64Array((numSteps + 1) * 2);
  let seg = 0;

  for (let k = 0; k <= numSteps; k++) {
    const targetD = numSteps === 0 ? 0 : (totalLen * k) / numSteps;
    while (seg < n - 2 && cumLen[seg + 1] < targetD) {
      seg++;
    }
    const d0 = cumLen[seg];
    const d1 = cumLen[seg + 1];
    const span = d1 - d0;
    const t = span > 0 ? Math.min(1, Math.max(0, (targetD - d0) / span)) : 0;
    out[k * 2] = pts[seg * 2] + t * (pts[(seg + 1) * 2] - pts[seg * 2]);
    out[k * 2 + 1] = pts[seg * 2 + 1] + t * (pts[(seg + 1) * 2 + 1] - pts[seg * 2 + 1]);
  }

  return out;
}

/**
 * Convert raw strokes `Array<Array<[x, y]>>` into a flat `[T, 8]` Float32Array
 * matching Python `strokes_to_features()`.
 *
 * Channels: `[x, y, dx, dy, cos_theta, sin_theta, pen_down, is_end]`.
 *
 * @param {Array<Array<[number, number]>>} strokes
 * @param {Partial<typeof DEFAULT_FEATURE_CONFIG>} [configOverrides]
 * @param {number | null} [fallbackNominalScale=null]
 * @returns {{ data: Float32Array, length: number, channels: number }}
 */
export function strokesToFeatures(strokes, configOverrides = {}, fallbackNominalScale = null) {
  const cfg = { ...DEFAULT_FEATURE_CONFIG, ...configOverrides };
  const cleaned = [];
  for (let i = 0; i < strokes.length; i++) {
    const c = cleanStroke(strokes[i], cfg.dedup_epsilon);
    if (c.length > 0) cleaned.push(c);
  }
  if (cleaned.length === 0) {
    return { data: new Float32Array(0), length: 0, channels: cfg.channels };
  }

  const { minX, medianY, scale } = computeRobustScale(cleaned, cfg, fallbackNominalScale);
  const resampled = [];
  let totalPts = 0;

  for (let s = 0; s < cleaned.length; s++) {
    const arr = cleaned[s];
    const n = arr.length >> 1;
    const norm = new Float64Array(arr.length);
    for (let i = 0; i < n; i++) {
      norm[i * 2] = (arr[i * 2] - minX) / scale;
      norm[i * 2 + 1] = (arr[i * 2 + 1] - medianY) / scale;
    }
    const rs = resampleStrokeByArclength(norm, cfg);
    if (rs.length > 0) {
      resampled.push(rs);
      totalPts += rs.length >> 1;
    }
  }

  if (totalPts === 0) {
    return { data: new Float32Array(0), length: 0, channels: cfg.channels };
  }

  // Cap at cfg.max_points cleanly if user draws an extra-long equation (keep all strokes up to cap).
  const cappedPts = Math.min(totalPts, cfg.max_points);
  const feats = new Float32Array(cappedPts * 8);

  let cursor = 0;
  for (let s = 0; s < resampled.length && cursor < cappedPts; s++) {
    const rs = resampled[s];
    const n = Math.min(rs.length >> 1, cappedPts - cursor);
    for (let i = 0; i < n; i++) {
      const base = (cursor + i) * 8;
      feats[base] = rs[i * 2];
      feats[base + 1] = rs[i * 2 + 1];
      if (i > 0) feats[base + 6] = 1.0; // pen_down = 1 inside stroke
    }
    feats[(cursor + n - 1) * 8 + 7] = 1.0; // is_end = 1 at stroke end
    cursor += n;
  }

  const clip = cfg.delta_clip;
  for (let t = 1; t < cappedPts; t++) {
    const cur = t * 8;
    const prev = (t - 1) * 8;
    // Use Float32 values stored in feats to mirror Python's np.diff(feats[:, 0]) in float32.
    const rawDx = feats[cur] - feats[prev];
    const rawDy = feats[cur + 1] - feats[prev + 1];
    const norm = Math.hypot(rawDx, rawDy);
    if (norm > 1e-6) {
      feats[cur + 4] = rawDx / norm;
      feats[cur + 5] = rawDy / norm;
    }
    feats[cur + 2] = Math.max(-clip, Math.min(clip, rawDx));
    feats[cur + 3] = Math.max(-clip, Math.min(clip, rawDy));
  }

  return { data: feats, length: cappedPts, channels: 8 };
}
