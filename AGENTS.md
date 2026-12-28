# Agent Notes (`nanoboard`)

- **Zero-build vanilla ES modules:** Plain HTML/CSS/JS; KaTeX is the only external runtime dependency. Keep it slim and fast on mobile.
- **Feature Registry (READ FIRST for Math Ink work):** [docs/math-ink-features.md](docs/math-ink-features.md) is the single source of truth for all Math Ink features, module boundaries, state machine, and invariants.
- **Modularity rule:** Put pure logic (parsing, geometry, caching) in DOM-free modules under `src/ink/` or `src/model/`; keep `src/tools/` as thin pointer/lifecycle orchestrators and keep core app hooks minimal.
- **Keep docs & tests synced:** Whenever you add, change, or remove a usability feature, update `docs/math-ink-features.md` and run both test suites:
  - `node --test tests/ink.test.js`
  - `node -e "import('./tests/core.test.js').then(m => m.runTests()).then(r => console.log(r.filter(x => x.pass).length + '/' + r.length))"`
- **Cache busting:** Bump the `?v=N` query string in `index.html` and modified ES module imports when pushing live preview changes to GitHub Pages.
