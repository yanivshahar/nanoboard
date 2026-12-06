/**
 * Shared JSDoc type definitions for nanoboard.
 * Using JSDoc types keeps the app zero-build while providing full editor IntelliSense.
 */

/** @typedef {'ink' | 'blue' | 'red' | 'green' | 'amber' | 'purple'} PaletteKey */
/** @typedef {'sm' | 'md' | 'lg'} StrokeSize */
/** @typedef {'whiteboard' | 'blackboard'} ThemeMode */
/** @typedef {'math' | 'mixed'} LatexMode */

/**
 * @typedef {Object} BaseBoardItem
 * @property {string} id
 * @property {string} type
 * @property {number} updatedAt
 * @property {string} updatedBy
 * @property {boolean} deleted
 */

/**
 * @typedef {BaseBoardItem & {
 *   type: 'stroke',
 *   color: PaletteKey,
 *   size: StrokeSize,
 *   points: Array<[number, number, number]>
 * }} StrokeItem
 */

/**
 * @typedef {BaseBoardItem & {
 *   type: 'latex',
 *   x: number,
 *   y: number,
 *   content: string,
 *   mode: LatexMode,
 *   color: PaletteKey,
 *   scale: number,
 *   width?: number
 * }} LatexItem
 */

/** @typedef {StrokeItem | LatexItem} BoardItem */

/**
 * @typedef {Object} PeerPresence
 * @property {string} clientId
 * @property {string} name
 * @property {string} color
 * @property {number} lastSeen
 */

/**
 * @typedef {Object} ToolPointerEvent
 * @property {PointerEvent} originalEvent
 * @property {number} sx Screen X relative to stage
 * @property {number} sy Screen Y relative to stage
 * @property {number} wx World X
 * @property {number} wy World Y
 * @property {number} pressure Stylus/touch pressure (0..1)
 * @property {HTMLElement | null} latexEl Closest `.latex-node` element if any
 * @property {string | null} latexId Item ID of `.latex-node` if any
 * @property {boolean} isResizeHandle Whether target is `.latex-resize-handle`
 */

/**
 * @typedef {Object} Tool
 * @property {string} id
 * @property {string} label
 * @property {string} cursor
 * @property {string} [shortcut]
 * @property {(ev: ToolPointerEvent) => void} [onPointerDown]
 * @property {(ev: ToolPointerEvent) => void} [onPointerMove]
 * @property {(ev: ToolPointerEvent) => void} [onPointerUp]
 * @property {() => void} [onCancel]
 * @property {() => void} [onDeactivate]
 */

export {};
