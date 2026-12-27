---
trigger: glob
globs: "**/src/adapters/ui/**, **/src/adapters/renderer/**, **/src/application/**, **/src/application/presentation/**, **/src/adapters/input/**, **/src/main.ts, **/tests/e2e/**"
description: "Canonical Conquestoria UI panel, renderer invalidation, sprite, session publication, and input reliability rules."
---

Before editing UI, renderer, presentation, app controller, input, or E2E interaction files, read the matching canonical rules:
- For `src/adapters/ui/**`, `src/adapters/renderer/**`, `src/main.ts`:
  - `.claude/rules/ui-panels.md`
  - Activate the `button-styling` skill (`.claude/skills/button-styling/SKILL.md`) before creating or editing buttons in `src/adapters/ui/`.
- For any `*forecast*` file in `src/` or `tests/`:
  - `.claude/rules/battle-forecast.md`
- For `src/adapters/ui/notification-*.ts`, `src/application/notification-routes/**`, `src/application/presentation/**`:
  - `.claude/rules/notification-routes.md`
- For `src/adapters/renderer/**`:
  - `.claude/rules/renderer-invalidation.md`
  - `.claude/rules/sprites.md` (for `src/adapters/renderer/sprites/**`, `terrain/**`, `improvements/**`, `hex-renderer.ts`).
- For `src/application/**`, `src/application/presentation/**`, `src/main.ts`:
  - `.claude/rules/session-publication.md`
  - `.claude/rules/action-contracts.md` (for `src/application/controllers/**`).
- For `src/adapters/input/**`, `src/adapters/ui/**`, `src/application/controllers/**`, `tests/e2e/**`:
  - `.claude/rules/input-reliability.md`
  - `.claude/rules/action-contracts.md` (for `src/adapters/input/**`).
