/**
 * Dedicated one-handed pan tool for infinite canvas navigation.
 *
 * @param {{
 *   viewport: import('../core/viewport.js').Viewport,
 *   stageEl: HTMLElement,
 * }} deps
 * @returns {import('../model/types.js').Tool}
 */
export function createPanTool(deps) {
  let panning = false;
  let last = { x: 0, y: 0 };

  return {
    id: 'pan',
    label: 'Pan',
    cursor: 'grab',
    shortcut: 'H',

    onPointerDown(ev) {
      panning = true;
      last = { x: ev.sx, y: ev.sy };
      deps.stageEl.dataset.cursor = 'grabbing';
    },

    onPointerMove(ev) {
      if (!panning) return;
      deps.viewport.panBy(ev.sx - last.x, ev.sy - last.y);
      last = { x: ev.sx, y: ev.sy };
    },

    onPointerUp() {
      panning = false;
      deps.stageEl.dataset.cursor = 'grab';
    },

    onCancel() {
      panning = false;
      deps.stageEl.dataset.cursor = 'grab';
    },
  };
}
