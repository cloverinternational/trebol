/**
 * The work card's own styles. Tern draws every step head (`tool`, muted/strong/path/command spans, the
 * half-second timer, the spinner) from its built-in sheets, so this only styles the few things the bridge
 * contributes: the one Inspect affordance, the tracked-task line and the quiet live card. Each step keeps its
 * native icon, indentation and rail (Tern 0.9.40 draws a 1px rail beside inline step bodies), as in omp.
 *
 * Stick to the selector subset Tern supports (`tern docs styles/css`): no leading region
 * element — a program sheet is prefixed with `[data-scope]`.
 * Font sizes are `calc(var(--sf-fs, 13px) * N / 13)` so they follow the terminal font with or without Tern's
 * region zoom (see composer-style.ts).
 */
export const TERN_WORK_CSS = `
[data-role='tern.work-body'] { margin-top: 2px; }
/* Active work is not a warning. Tern paints a running tool card with its theme's live colour and pending
   tint; in imported palettes those come out orange, so the turn's own live card overrides both to quiet
   neutral. Motion stays (the spinner still turns), and a step's error tint is untouched. */
[data-role='tern.work-live'].sf-tool.card.st-running,
[data-role='tern.work-live'].sf-tool.card.st-pending {
  --live: var(--t2);
  --sf-tint-pending: transparent;
  background: transparent;
}
/* The one affordance in the tree: quiet text, no pill, no border, no background. */
[data-role='tern.work-inspect'] { color: var(--t3); font-size: calc(var(--sf-fs, 13px) * 10 / 13); letter-spacing: 0.02em; }
[data-role='tern.work-inspect']:hover { color: var(--t1); }
[data-role='tern.work-focus'] { color: var(--accent); font-size: calc(var(--sf-fs, 13px) * 11 / 13); }
`;
