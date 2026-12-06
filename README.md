# nanoboard

**Live app:** https://yanivshahar.github.io/nanoboard/

A lightweight, 100% static collaborative whiteboard and blackboard for scribbling math together in real time. No accounts, no backend to host, and no build step.

## What it does

- **Whiteboard and blackboard toggle (`B`):** Flip between a light whiteboard and a dark chalkboard at any time. Ink and accent colors automatically adjust so your equations stay easy to read on both.
- **Type LaTeX anywhere (`L` or `$`):** Click or tap anywhere on the infinite canvas to drop an equation with instant KaTeX preview. It defaults to math mode so you can type `\frac{1}{2}` directly, with a one-click toggle per box for mixed text and `$...$` math, plus a quick-insert symbol bar for phones. Double-click or double-tap any equation to edit it.
- **Simple math scribbling (`P`, `E`, `V`, `H`):** Smooth freehand drawing (with stylus pressure when available), whole-stroke eraser, select/move/resize, and per-user Undo/Redo (`Ctrl+Z` / `Ctrl+Shift+Z`) that won't undo someone else's work.
- **Works on phone and PC:** Two-finger pinch-zoom and pan on touchscreens, scroll-zoom and `Space + drag` on desktop.
- **Room-based live collaboration:** Open a room link (`#room=...`) on your phone and computer or send it to a friend to draw and type math together. Boards also auto-save locally in your browser and can be exported/imported as `.nanoboard.json`.

## Privacy and stack

`nanoboard` has only one external dependency: **KaTeX** (loaded from jsDelivr with Subresource Integrity on its stylesheet).

Real-time syncing uses a small zero-dependency WebSocket relay client (`src/sync/mqttRelayTransport.js`) connected to public MQTT-over-WSS brokers, paired with native `BroadcastChannel` for instant multi-tab sync. All messages are end-to-end encrypted in the browser with Web Crypto (`AES-GCM-256`) using a key derived from the room ID, and brokers only see a SHA-256 hash of the room name. Anyone who has the room link can join and read the board, so treat room links like unlisted invite links.

## Running locally

Any static file server works:

```bash
cd nanoboard
python -m http.server 8000
```

Open `http://localhost:8000` in your browser, or run the unit tests at `http://localhost:8000/tests/test.html`.

## Project structure

The codebase is plain ES Modules split into small, independent pieces so new features are easy to drop in:

```text
src/
├── core/      # eventBus, viewport (pan/zoom), state (LWW sync store), history (per-user undo)
├── model/     # JSDoc types, theme color palette, stroke geometry & safe LaTeX rendering
├── renderer/  # High-DPI 2D canvas, KaTeX DOM overlay, remote cursors
├── tools/     # toolRegistry + pen, eraser, latex, select, pan
├── sync/      # BaseTransport, MqttRelayTransport, BroadcastTransport, crypto, SyncEngine, storage
└── ui/        # toolbar, roomBar, latexEditor, toast
```

- **Add a tool:** Implement `{ id, label, cursor, shortcut, onPointerDown, onPointerMove, onPointerUp, onCancel }` in `src/tools/` and register it in `src/main.js`.
- **Add a new item type:** Define it in `src/model/types.js`, validate it in `src/sync/storage.js`, and render it in `canvasRenderer.js` or a new overlay. Sync, undo/redo, and export/import pick it up automatically.
- **Use your own backend:** Subclass `BaseTransport` in `src/sync/transport.js` and pass it into `SyncEngine` in `src/main.js`.
