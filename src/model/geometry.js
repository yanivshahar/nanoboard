import { round2 } from '../core/id.js';

/**
 * Pure geometry, stroke processing, and hit-testing helpers.
 */

/**
 * Squared distance from point (px, py) to line segment (ax, ay)-(bx, by).
 * @param {number} px
 * @param {number} py
 * @param {number} ax
 * @param {number} ay
 * @param {number} bx
 * @param {number} by
 * @returns {number}
 */
export function distToSegmentSq(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) {
    const ex = px - ax;
    const ey = py - ay;
    return ex * ex + ey * ey;
  }
  let t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const projX = ax + t * dx;
  const projY = ay + t * dy;
  const ex = px - projX;
  const ey = py - projY;
  return ex * ex + ey * ey;
}

/**
 * Lightweight distance-based point thinning that preserves endpoints and crisp math corners.
 * @param {Array<[number, number, number]>} points
 * @param {number} [minDist=1.5]
 * @returns {Array<[number, number, number]>}
 */
export function thinStrokePoints(points, minDist = 1.5) {
  if (!points || points.length <= 2) return points ? points.slice() : [];
  const minDistSq = minDist * minDist;
  const out = [points[0]];
  let last = points[0];
  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i];
    const dx = p[0] - last[0];
    const dy = p[1] - last[1];
    if (dx * dx + dy * dy >= minDistSq) {
      out.push(p);
      last = p;
    }
  }
  out.push(points[points.length - 1]);
  return out;
}

/**
 * Compute world-space axis-aligned bounding box of a stroke.
 * @param {{ points: Array<[number, number, number]> }} stroke
 * @returns {{ minX: number, minY: number, maxX: number, maxY: number }}
 */
export function getStrokeBounds(stroke) {
  const pts = stroke.points;
  if (!pts || pts.length === 0) {
    return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of pts) {
    if (p[0] < minX) minX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] > maxY) maxY = p[1];
  }
  return { minX, minY, maxX, maxY };
}

/**
 * Hit-test a world-space point against a stroke (handles single-point dots as well as polylines).
 * @param {{ points: Array<[number, number, number]> }} stroke
 * @param {number} wx
 * @param {number} wy
 * @param {number} [tolerance=10]
 * @returns {boolean}
 */
export function hitTestStroke(stroke, wx, wy, tolerance = 10) {
  const pts = stroke?.points;
  if (!pts || pts.length === 0) return false;
  const b = getStrokeBounds(stroke);
  if (
    wx < b.minX - tolerance ||
    wx > b.maxX + tolerance ||
    wy < b.minY - tolerance ||
    wy > b.maxY + tolerance
  ) {
    return false;
  }
  const tolSq = tolerance * tolerance;
  if (pts.length === 1) {
    const dx = wx - pts[0][0];
    const dy = wy - pts[0][1];
    return dx * dx + dy * dy <= tolSq;
  }
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const c = pts[i + 1];
    if (distToSegmentSq(wx, wy, a[0], a[1], c[0], c[1]) <= tolSq) {
      return true;
    }
  }
  return false;
}

/**
 * Translate all points in a stroke by (dx, dy) in world coordinates.
 * @param {{ points: Array<[number, number, number]> }} stroke
 * @param {number} dx
 * @param {number} dy
 * @returns {Array<[number, number, number]>}
 */
export function translateStroke(stroke, dx, dy) {
  return stroke.points.map(([x, y, p]) => [round2(x + dx), round2(y + dy), p]);
}
