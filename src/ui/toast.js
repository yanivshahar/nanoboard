/**
 * Lightweight non-blocking toast notification helper.
 * @param {string} message
 * @param {number} [durationMs=2400]
 */
export function showToast(message, durationMs = 2400) {
  const root = document.getElementById('toast-root');
  if (!root) return;
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = message;
  root.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 180ms ease';
    setTimeout(() => el.remove(), 200);
  }, durationMs);
}
