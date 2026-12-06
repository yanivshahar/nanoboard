# nanoboard

A **100% static**, lightweight, collaborative math whiteboard & blackboard web app with live **KaTeX** rendering and room-based sessions — ready for **GitHub Pages** with zero build step.

## Features

- **Whiteboard ↔ Blackboard Toggle (`B`)** — Semantic color tokens (`ink`, `blue`, `red`, `green`, `amber`, `purple`) automatically invert and retune for crisp contrast on both light whiteboard and dark chalkboard surfaces.
- **Type LaTeX Anywhere (`L` or `$`)** — Click/tap anywhere on the infinite canvas to open a live KaTeX preview editor. Math-first by default, with a 1-click toggle per box for mixed text + `$...$` / `$$...$$` math, plus a mobile-friendly quick-math symbol bar. Double-click/tap any equation to re-edit.
- **Math-Scribble Drawing (`P`, `E`, `V`, `H`)** — Smooth High-DPI freehand ink with stylus pressure support, stroke/item eraser, select/move/scale, and per-user Undo/Redo (`Ctrl+Z` / `Ctrl+Shift+Z`).
- **Mobile & PC Native Ergonomics** — Unified Pointer Events, two-finger pinch-zoom & pan on touchscreens, scroll-zoom and `Space + drag` on desktop, and `visualViewport`-aware floating editor positioning.
- **Room-Based Real-Time Collaboration** — Share `#room=<id>` links to collaborate live with remote cursors and real-time stroke/LaTeX syncing over serverless P2P WebRTC (`@trystero-p2p/nostr`) + local `BroadcastChannel` for instant multi-tab sync. Auto-saves per room to `localStorage` and supports `.nanoboard.json` export/import.

## Running Locally

Because `nanoboard` uses zero-build native ES Modules, any static file server works:

```bash
cd nanoboard
python -m http.server 8000
```

Then open `http://localhost:8000` (and open a second tab with the same `#room=...` URL to watch real-time sync in action).

Run the browser unit tests at `http://localhost:8000/tests/test.html`.

## Deploying to GitHub Pages

1. Push the `nanoboard` directory to a GitHub repository.
2. Go to **Settings → Pages → Build and deployment** and select **Deploy from a branch** (`main` / root).
3. All asset paths are relative (`./styles/...`, `./src/...`), so it works at both root domains and project subpaths (`https://<user>.github.io/nanoboard/`).

## Architecture & Extending `nanoboard`

```text
src/
├── core/        # eventBus, viewport (infinite camera), state (LWW CRDT), history (per-user undo)
├── model/       # types (JSDoc), palette (semantic theme colors), geometry & safe LaTeX renderer
├── renderer/    # canvasRenderer (High-DPI 2D), latexOverlay (DOM KaTeX), cursorOverlay
├── tools/       # toolRegistry + pluggable tools (pen, eraser, latex, select, pan)
├── sync/        # BaseTransport, TrysteroTransport, BroadcastTransport, CompositeTransport, SyncEngine, storage
└── ui/          # toolbar, roomBar, latexEditor, toast
```

- **Add a new tool:** Create `src/tools/myTool.js` returning `{ id, label, cursor, shortcut, onPointerDown, onPointerMove, onPointerUp, onCancel }` and register it in `src/main.js` via `tools.register(...)`.
- **Add a new board item type** (e.g., shapes, sticky notes, graphs): Add its JSDoc type in `src/model/types.js`, validate it in `isValidBoardItem` (`src/sync/storage.js`), and render it in `canvasRenderer.js` or a new overlay. Sync, LWW conflict resolution, Undo/Redo, and JSON export/import work automatically.
- **Swap the sync backend** (e.g., WebSockets, Supabase, Firebase): Subclass `BaseTransport` in `src/sync/` and pass it into `SyncEngine` in `src/main.js`.
