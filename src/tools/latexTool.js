/**
 * LaTeX placement tool: click/tap anywhere on the board to open the live KaTeX editor,
 * or click an existing LaTeX node to edit it.
 *
 * @param {{
 *   onOpenNew: (wx: number, wy: number, sx: number, sy: number) => void,
 *   onOpenExisting: (id: string) => void,
 * }} deps
 * @returns {import('../model/types.js').Tool}
 */
export function createLatexTool(deps) {
  return {
    id: 'latex',
    label: 'LaTeX',
    cursor: 'text',
    shortcut: 'L',

    onPointerDown(ev) {
      if (ev.latexId) {
        deps.onOpenExisting(ev.latexId);
      } else {
        deps.onOpenNew(ev.wx, ev.wy, ev.sx, ev.sy);
      }
    },
  };
}
