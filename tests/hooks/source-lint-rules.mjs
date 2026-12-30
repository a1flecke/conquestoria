import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { ESLint } from 'eslint';
import { compareFindings, countFindings, fingerprint, formatBaseline, parseBaseline } from '../../scripts/lint/source-lint-baseline.mjs';

const root = resolve(import.meta.dirname, '../..');
// Each fixture supplies different text for the same file. In CI the parser's
// single-run optimization otherwise reads the on-disk project instead.
const eslint = new ESLint({
  cwd: root,
  overrideConfig: {
    languageOptions: { parserOptions: { disallowAutomaticSingleRunInference: true } },
  },
});

async function ruleIds(source, path = 'src/main.ts') {
  // Use real project paths so these examples exercise the strict project and the
  // same file selectors used by the production lint command.
  const [result] = await eslint.lintText(source, { filePath: resolve(root, path) });
  assert.ok(result);
  for (const message of result.messages) assert.ok(message.ruleId, message.message);
  return result.messages.map(message => message.ruleId);
}

const cases = [
  {
    rule: 'no-restricted-syntax',
    bad: `declare const state: { units: Record<string, { id: string }> }; declare const unit: { id: string };
      export const next = { ...state, units: { ...state.units, [unit.id]: unit } };`,
    good: `import type { GameState, Unit } from '@/core/types'; import { withUnit } from '@/domain/civs';
      declare const state: GameState; declare const unit: Unit; export const next = withUnit(state, unit);`,
  },
  {
    rule: 'no-restricted-syntax',
    bad: `declare const state: { cities: Record<string, { id: string }> }; declare const city: { id: string };
      export const next = { ...state, cities: { ...state.cities, [city.id]: city } };`,
    good: `import type { City, GameState } from '@/core/types'; import { withCity } from '@/domain/civs';
      declare const state: GameState; declare const city: City; export const next = withCity(state, city);`,
  },
  {
    rule: 'no-restricted-syntax',
    bad: `declare const state: { civilizations: Record<string, { gold: number }> }; declare const id: string;
      export const next = { ...state, civilizations: { ...state.civilizations, [id]: { gold: 0 } } };`,
    good: `import type { GameState } from '@/core/types'; import { withMajorCiv } from '@/domain/civs';
      declare const state: GameState; declare const id: string;
      export const next = withMajorCiv(state, id, civ => ({ ...civ, gold: 0 }));`,
  },
  {
    rule: 'no-restricted-syntax',
    bad: `import type { GameState } from '@/core/types'; import { requireIndex } from '@/kernel/record-entry';
      declare const state: GameState; declare const id: string; export const civ = requireIndex(state.civilizations, id);`,
    good: `import type { GameState } from '@/core/types'; import { requireMajorCiv } from '@/domain/civs';
      declare const state: GameState; declare const id: string;
      export const civ = requireMajorCiv(state.civilizations, id, 'example');`,
  },
  {
    rule: 'no-restricted-syntax',
    bad: 'export function compareIds(a: string, b: string) { return a.localeCompare(b); }',
    good: "export { compareIds } from '@/kernel/compare';",
  },
  {
    rule: 'no-unsanitized/property',
    bad: 'declare const svg: string; document.body.innerHTML = svg;',
    good: `declare function trustedSpriteMarkup(markup: string): string; declare const svg: string;
      document.body.innerHTML = trustedSpriteMarkup(svg);`,
  },
  {
    rule: 'no-restricted-syntax',
    bad: 'export function trustedSpriteMarkup(markup: string) { return markup; }',
    good: "export { trustedSpriteMarkup } from '@/kernel/trusted-markup';",
  },
  {
    rule: '@typescript-eslint/switch-exhaustiveness-check',
    bad: `function resolve(mode: 'first' | 'second') {
      switch (mode) { case 'first': return 1; }
    }`,
    good: `function resolve(mode: 'first' | 'second') {
      switch (mode) { case 'first': return 1; case 'second': return 2; }
    }`,
  },
  {
    rule: '@typescript-eslint/no-floating-promises',
    bad: 'export function save() { Promise.resolve(1); }',
    good: 'export async function save() { await Promise.resolve(1); }',
  },
  {
    rule: '@typescript-eslint/no-misused-promises',
    bad: 'declare function listen(handler: () => void): void; listen(async () => {});',
    good: `declare function listen(handler: () => void): void;
      listen(() => { Promise.resolve(1).catch(() => {}); });`,
  },
  {
    rule: '@typescript-eslint/no-unnecessary-condition',
    bad: 'export function label(value: string) { return value ?? "fallback"; }',
    good: 'export function label(value: string | undefined) { return value ?? "fallback"; }',
  },
  {
    rule: '@typescript-eslint/ban-ts-comment',
    bad: '// @ts-ignore\nconst label: string = 42;',
    good: 'const label: string = String(42);',
  },
  {
    rule: 'no-restricted-syntax',
    path: 'src/adapters/renderer/sprites/beasts.tsx',
    bad: 'declare const label: number; const value = (label as\n unknown) as string;',
    good: 'declare const label: unknown; const value = label as string;',
  },
  {
    rule: 'no-unsanitized/property',
    bad: 'declare const name: string; document.body.innerHTML = `<p>${name}</p>`;',
    good: 'declare const name: string; document.body.textContent = name;',
  },
  {
    rule: 'no-unsanitized/method',
    bad: 'declare const name: string; document.body.insertAdjacentHTML("beforeend", name);',
    good: 'declare const name: string; document.body.append(document.createTextNode(name));',
  },
  {
    rule: 'no-restricted-syntax',
    bad: 'document.body.insertAdjacentHTML("beforeend", `<p>${1}</p>`);',
    good: 'document.body.insertAdjacentHTML("beforeend", `<p>1</p>`);',
  },
  {
    rule: 'conquestoria/no-unseeded-random',
    bad: 'const sample = Math["random"](); // use the seeded generator here',
    good: 'export function sample(Math: { random(): number }) { return Math.random(); }',
  },
  {
    rule: 'conquestoria/no-unseeded-random',
    bad: 'const generator = globalThis.Math; const sample = generator.random();',
    good: 'export function sample(rng: () => number) { return rng(); }',
  },
  {
    rule: 'no-restricted-syntax',
    path: 'src/engine/ai/ai-production.ts',
    bad: 'export function score(buildingId: string) { return ["warhead"].includes(buildingId); }',
    good: 'export function score(buildingId: string) { return buildingId.length > 0; }',
  },
  {
    rule: 'no-restricted-syntax',
    path: 'src/engine/ai/ai-production.ts',
    bad: 'export function score(buildingId: string) { return buildingId === "warhead"; }',
    good: 'export function score(buildingId: string) { return ["barracks"].includes(buildingId); }',
  },
];

for (const { rule, path, bad, good } of cases) {
  test(`${rule} rejects the violation and accepts the supported alternative`, async () => {
    assert.ok((await ruleIds(bad, path)).includes(rule), `expected ${rule}`);
    assert.deepEqual(await ruleIds(good, path), []);
  });
}

test('baseline permits line moves and rejects new or stale occurrences', () => {
  const message = { line: 1, ruleId: 'test/rule', message: 'Use the canonical helper.' };
  const original = fingerprint(message, ['  oldCode();']);
  const moved = fingerprint({ ...message, line: 2 }, ['', '    oldCode();']);
  const replacement = fingerprint(message, ['newCode();']);
  const expected = countFindings([original]);
  assert.deepEqual(compareFindings(countFindings([moved]), expected), {
    added: new Map(), removed: new Map(),
  });
  assert.deepEqual(compareFindings(countFindings([moved, moved]), expected), {
    added: new Map([[original, 1]]), removed: new Map(),
  });
  assert.deepEqual(compareFindings(countFindings([replacement]), expected), {
    added: new Map([[replacement, 1]]), removed: new Map([[original, 1]]),
  });
});

test('baseline round-trips and rejects duplicate entries', () => {
  const path = 'src/file with a space.ts';
  const id = fingerprint({ line: 1, ruleId: 'test/rule', message: 'Example.' }, ['example();']);
  const expected = new Map([[path, countFindings([id, id])]]);
  const validFile = file => file === path;
  assert.deepEqual(parseBaseline(formatBaseline(expected), validFile), expected);
  assert.throws(() => parseBaseline(`${path}\t${id} ${id}\n`, validFile), /duplicate baseline fingerprint/);
  assert.throws(() => parseBaseline(`${path}\t${id}\n${path}\t${id}\n`, validFile), /duplicate baseline file/);
});

const ownership = 'conquestoria/source-ownership';
const transitions = 'conquestoria/source-transitions';
const presentation = 'conquestoria/source-presentation';
const seeds = 'conquestoria/simulation-seeds';

const migratedCases = [
  [ownership, 'first city', 'src/main.ts', 'const city = civ["cities"][0];', 'const cities = civ.cities;'],
  [ownership, 'capital ordering exemption', 'src/engine/ai/basic-ai.ts', null, 'const capital = civ.cities[0];'],
  [ownership, 'city roster', 'src/engine/ai/basic-ai.ts', 'const count = civ.cities["length"];', 'const count = getOwnedCityCount(state, id);'],
  [ownership, 'unit roster', 'src/engine/ai/basic-ai.ts', 'const count = state.civilizations[id].units.length;', 'const count = snapshot.units.length;'],
  [ownership, 'local lists remain legal', 'src/main.ts', null, 'const first = cities[0]; const count = units.length + cities.length;'],
  [ownership, 'round-phase ordering', 'src/engine/turn/round-phases/per-civ/general-candidates.ts', null, 'const count = civ.cities.length + civ.units.length;'],
  [ownership, 'literal player ownership', 'src/main.ts', 'const owns = "player" === unit.owner;', 'const owns = unit.owner === state.currentPlayer;'],
  [ownership, 'research mutation', 'src/main.ts', 'civ.techState["researchProgress"] += points;', 'const intel = { researchProgress: civ.techState.researchProgress };'],
  [ownership, 'research rebuild', 'src/main.ts', 'const next = { ...tech, researchProgress: tech.researchProgress - cost };', 'const next = applyResearchBonus(state, civId, points);'],
  [ownership, 'research zero', 'src/main.ts', 'const next = { ...tech, researchProgress: 0 };'],
  [ownership, 'research owner', 'src/domain/research/research.commands.ts', null, 'const next = { ...tech, researchProgress: tech.researchProgress + science };'],
  [ownership, 'research migration', 'src/engine/persistence/migrations/steps/generated-generals.ts', null, 'civ.techState.researchProgress = 0;'],
  [ownership, 'city catalog runtime import', 'src/domain/production/buildings.catalog.ts', 'import { isSpyUnitType }\n  from "./espionage-system";', 'import { isSpyUnitType } from "@/domain/roster";'],
  [ownership, 'city runtime import', 'src/domain/cities/city.turn.ts', 'import { isSpyUnitType }\n  from "./espionage-system";', 'import { isSpyUnitType } from "@/domain/roster";'],
  [ownership, 'observer authority import in a notification route', 'src/application/notification-routes/world-routes.ts', 'export { evaluateVictory } from "@/systems/victory-system";', 'import { getCivilizationLiveness } from "@/domain/civs";'],
  [ownership, 'observer authority import', 'src/engine/ai/basic-ai.ts', 'export { evaluateVictory } from "@/systems/victory-system";', 'import { getCivilizationLiveness } from "@/domain/civs";'],
  [ownership, 'victory liveness', 'src/systems/victory-system.ts', 'const roster = state.civilizations[id]["units"];', 'const facts = getCivilizationLiveness(state, id);'],
  [ownership, 'World Age cannot gate diplomacy', 'src/domain/diplomacy/diplomacy-actions.rules.ts',
    'import type { GameState } from "@/core/types"; declare const campaign: GameState; const era = campaign["era"];',
    'declare const civ: { era: number }; const era = civ.era;'],
  [ownership, 'diplomacy action context is required', 'src/domain/diplomacy/diplomacy-actions.rules.ts',
    'export function getAvailableActions(state: {}, target: string, era: number) { return []; }',
    'export function getAvailableActions(state: {}, target: string,\n  opts: DiplomacyActionContext) { return []; }'],
  [transitions, 'session indexed mutation', 'src/main.ts', 'session["getState"]().cities[id].name = label;', 'const name = session.getState().cities[id].name;'],
  [transitions, 'session deletion', 'src/main.ts', 'delete session.getState().units[id];', 'session.commit(next);'],
  [transitions, 'session array mutation', 'src/main.ts', 'session.getState()\n  .cities[id].buildQueue["splice"](0, 1);', 'const queue = session.getState().cities[id].buildQueue.slice(1);'],
  [transitions, 'removed session method', 'src/main.ts', 'session["setStateWithoutRefresh"](next);', '// setStateWithoutRefresh was removed.\nsession.commit(next);'],
  [transitions, 'unpublished adoption', 'src/main.ts', 'deps.unpublished["adopt"](next, "pre-world-entry");', 'session.commit(next);'],
  [transitions, 'unpublished owner', 'src/application/controllers/campaign-entry-controller.ts', null, 'unpublished.adopt(next, "viewer-not-yet-revealed");'],
  [transitions, 'unpublished notification owner', 'src/application/bootstrap.ts', null, 'unpublished.adopt(next, "presentation-bookkeeping");'],
  [transitions, 'aliased low-level mover', 'src/main.ts', 'import { moveUnit as step } from "@/domain/units/low-level-move.commands"; step(unit, target, 1);', 'executeValidatedUnitMove(intent);'],
  [transitions, 'marked world actor move', 'src/main.ts', null, 'moveUnit(unit, target, 1); // movement-contract-exempt: ocean-only raider step'],
  [transitions, 'combat action gate', 'src/systems/city-capture-system.ts', 'if (attacker["hasActed"]) return;', 'if (!canSpendUnitAction(attacker, turn)) return;'],
  [transitions, 'combat action write', 'src/systems/city-capture-system.ts', null, 'attacker.hasActed = true;'],
  [transitions, 'positive combat fact', 'src/systems/city-capture-system.ts', null, 'const fought = attacker.hasActed; // seize-grant-gate-exempt: requires a fought unit'],
  [transitions, 'single-side war transition', 'src/engine/ai/basic-ai.ts', 'declareWar\n(diplomacy, target, turn);', 'declareMajorWar(state, owner, target);'],
  [transitions, 'minor diplomacy transition', 'src/systems/minor-civ-actions.ts', null, 'makePeace(diplomacy, target, turn);'],
  [transitions, 'single-side treaty transition', 'src/engine/ai/basic-ai.ts', 'signTreaty(diplomacy, a, b, type, turn, cap);', 'commitTreatyAgreement(state, a, b, type);'],
  [transitions, 'scenario treaty transition', 'src/engine/setup/scenario-steps/diplomacy-step.ts', null, 'signTreaty(diplomacy, a, b, type, turn, cap);'],
  [transitions, 'strategic strike primitive', 'src/main.ts', 'resolveStrategicStrike(state, civ, city);', 'executeStrategicLaunch(state, civ, city);'],
  [transitions, 'beast slay primitive', 'src/main.ts', 'recordBeastSlain(state, beast, hero);', 'applyCombatOutcomeToState(state, outcome);'],
  [transitions, 'direct unit delete', 'src/main.ts', 'delete next["units"][id];', 'removeUnits(state, [id]);'],
  [transitions, 'rest-destructure unit removal', 'src/main.ts', 'const { [id]: removed, ...remaining } = state.units;', 'const { [id]: selected } = state.units;'],
  [transitions, 'filter-rebuild unit removal', 'src/main.ts', 'const units = Object.fromEntries(Object.entries(state.units)\n  .filter(keep));', 'const entries = Object.entries(state.units).filter(keep);'],
  [transitions, 'unit removal owner', 'src/domain/units/unit-removal.commands.ts', null, 'delete units[id];'],
  [transitions, 'unit save repair', 'src/engine/persistence/migrations/steps/generated-generals.ts', null, 'delete units[id];'],
  [transitions, 'manual publication', 'src/application/controllers/player-action-controller.ts', 'deps.hud["update"]();', 'const ports = { updateHUD: () => deps.hud.update() };'],
  [transitions, 'deferred solo publication order', 'src/application/controllers/turn-flow-controller.ts',
    'async function end() { deps.updateHUD(); await replayAIMoves(moves); renderLoop.setGameState(state); }',
    'async function end() { renderLoop.setGameState(state); await replayAIMoves(moves); deps.updateHUD(); }'],
  [transitions, 'deferred solo publication count', 'src/application/controllers/turn-flow-controller.ts', 'renderLoop.setGameState(state);'],
  [transitions, 'deferred solo publication cannot vanish', 'src/application/controllers/turn-flow-controller.ts', 'await replayAIMoves(moves);'],
  [transitions, 'deferred solo publication rejects extra pushes', 'src/application/controllers/turn-flow-controller.ts',
    'async function end() { renderLoop.setGameState(state); await replayAIMoves(moves); deps.updateHUD(); deps.updateHUD(); }'],
  [seeds, 'hand-rolled LCG multiplier', 'src/domain/research/research.commands.ts', 'const seed = 48271 * state.turn;', 'const rng = createSimulationRng(state, key);'],
  [seeds, 'truncated entity ID', 'src/domain/research/research.commands.ts', 'const seed = unit.id["charCodeAt"](0);', 'const seed = lehmerFoldByCodePoint(0, unit.id);'],
  [seeds, 'canonical hash exemption', 'src/kernel/deterministic-hash.ts', null, 'const seed = source.charCodeAt(0) * 48271;'],
  [seeds, 'campaign identity in turn seeds', 'src/engine/ai/basic-ai.ts', 'const rng = createRng(`turn-${state["turn"]}`);', 'const rng = createRng(`turn-${state.gameId}-${state.turn}`);'],
  [presentation, 'raw color in HTML style', 'src/adapters/ui/diplomacy-panel.ts', 'const html = `<div style="background:${row["color"]}"></div>`;', 'const html = `<div style="background:${sanitizeHexColor(row.color)}"></div>`;'],
  [presentation, 'raw SVG fill color', 'src/adapters/ui/diplomacy-panel.ts', 'const svg = `<path fill="${civColor}"/>`;', 'const svg = `<path fill="${safeColor}"/>`;'],
  [presentation, 'bare button', 'src/adapters/ui/diplomacy-panel.ts', 'const button = document["createElement"]("button"); button.textContent = "Done";', 'const button = document.createElement("button");\nbutton.style.color = "red";'],
  [presentation, 'bare button in a notification route', 'src/application/notification-routes/map-routes.ts', 'const button = document["createElement"]("button"); button.textContent = "Done";', 'const button = document.createElement("button");\nbutton.style.color = "red";'],
  [presentation, 'button factory ownership', 'src/adapters/ui/ui-kit.ts', null, 'const button = document.createElement("button");'],
  [presentation, 'placeholder return', 'src/main.ts', 'const result = {\n count: [], // calculated later\n};', 'const result = {\n count: calculate(), // calculated here\n};'],
  [presentation, 'sprite overlay width', 'src/adapters/renderer/sprite-overlay.ts', 'style.cssText = `width: 128px;`;', 'style.cssText = `width:${camera.hexSize * SPRITE_OVERLAY_WORLD_SIZE_FACTOR}px;`;'],
  [presentation, 'responsive SVG dimensions', 'src/adapters/renderer/sprites/v2/index.ts', 'const svg = `<svg width="128">`;', 'const svg = `<svg width="100%">`;'],
  [presentation, 'sprite global export', 'src/adapters/renderer/sprites/beasts.tsx', 'Object["assign"](window, { Bear });', 'export { Bear };'],
  [presentation, 'sprite React import', 'src/adapters/renderer/sprites/beasts.tsx', 'import { useId } from "react";', 'import { jsx } from "@/adapters/renderer/sprites/jsx-runtime";'],
  ['conquestoria/ai-shift-left', 'demand seed literal zero owned count', 'src/engine/ai/ai-prepared-turn.ts',
    'declare function incrementalDemandSeed(r: string, s: string, p: number, o: number, c: number): unknown[]; export const d = incrementalDemandSeed("frontline", "crisis", 90, 0, 1);',
    'declare function incrementalDemandSeed(r: string, s: string, p: number, o: number, c: number): unknown[]; declare const ownedCount: number; export const d = incrementalDemandSeed("frontline", "crisis", 90, ownedCount, 1);'],
  ['conquestoria/ai-shift-left', 'demand seed literal missing assigned count', 'src/engine/ai/ai-prepared-turn.ts',
    'declare function mergePreparedForceDemands(a: unknown[], b: unknown[]): unknown[]; export const d = mergePreparedForceDemands([], [{ role: "naval-combat", source: "crisis", priority: 90 }]);',
    'declare function mergePreparedForceDemands(a: unknown[], b: unknown[]): unknown[]; declare const assigned: number; export const d = mergePreparedForceDemands([], [{ role: "naval-combat", source: "crisis", priority: 90, assigned }]);'],
  ['conquestoria/ai-shift-left', 'greedy mapDistance step without pathfinding', 'src/engine/ai/ai-pirate-response.ts',
    'declare function mapDistance(m: unknown, a: unknown, b: unknown): number; export function step(map: unknown, from: unknown, goal: unknown, coords: unknown[]) { const currentDistance = mapDistance(map, from, goal); return coords.filter(c => mapDistance(map, c, goal) < currentDistance); }',
    'declare function mapDistance(m: unknown, a: unknown, b: unknown): number; declare function getOperationalRoute(s: unknown, u: unknown, g: unknown): unknown[]; export function step(state: unknown, unit: unknown, map: unknown, from: unknown, goal: unknown, coords: unknown[]) { const route = getOperationalRoute(state, unit, goal); return route.length > 1 ? coords.filter(c => mapDistance(map, c, goal) >= 0) : []; }'],
  ['conquestoria/ai-shift-left', 'nearest target by sort', 'src/engine/ai/ai-pirate-response.ts',
    'declare function mapDistance(m: unknown, a: unknown, b: unknown): number; declare const map: unknown; declare const from: unknown; type T = { at: unknown }; declare const targets: T[]; export const pick = targets.sort((a, b) => mapDistance(map, from, a.at) - mapDistance(map, from, b.at))[0];',
    'declare function mapDistance(m: unknown, a: unknown, b: unknown): number; declare const map: unknown; declare const from: unknown; type T = { at: unknown }; declare const targets: T[]; // straight-line: a range check\nexport const pick = targets.sort((a, b) => mapDistance(map, from, a.at) - mapDistance(map, from, b.at))[0];'],
  ['conquestoria/ai-shift-left', 'nearest target by reduce in an NPC system', 'src/systems/beast-system.ts',
    'declare function mapDistance(m: unknown, a: unknown, b: unknown): number; declare const map: unknown; declare const from: unknown; type T = { at: unknown }; declare const targets: T[]; export const pick = targets.reduce((best, next) => mapDistance(map, from, next.at) < mapDistance(map, from, best.at) ? next : best);',
    'declare function mapDistance(m: unknown, a: unknown, b: unknown): number; declare const map: unknown; declare const from: unknown; type T = { at: unknown }; declare const targets: T[]; export const total = targets.reduce((sum, next) => sum + mapDistance(map, from, next.at), 0);'],
  ['conquestoria/ai-shift-left', 'nearest distance by Math.min', 'src/systems/pirate-ecology.ts',
    'declare function mapDistance(m: unknown, a: unknown, b: unknown): number; declare const map: unknown; declare const from: unknown; type T = { at: unknown }; declare const targets: T[]; export const near = Math.min(...targets.map(target => mapDistance(map, from, target.at)));',
    'declare function mapDistance(m: unknown, a: unknown, b: unknown): number; declare const map: unknown; declare const from: unknown; type T = { at: unknown }; declare const targets: T[]; export const near = Math.min(1, mapDistance(map, from, from));'],
  ['conquestoria/ai-shift-left', 'nearest target by a best-so-far loop', 'src/systems/barbarian-system.ts',
    'declare function mapDistance(m: unknown, a: unknown, b: unknown): number; declare const map: unknown; declare const from: unknown; type T = { at: unknown }; declare const targets: T[]; export function pick() { let best: T | undefined; let bestDist = 99; for (const target of targets) { const dist = mapDistance(map, from, target.at); if (dist < bestDist) { bestDist = dist; best = target; } } return best; }',
    'declare function mapDistance(m: unknown, a: unknown, b: unknown): number; declare const map: unknown; declare const from: unknown; type T = { at: unknown }; declare const targets: T[]; export function inRange() { const near: T[] = []; for (const target of targets) { const dist = mapDistance(map, from, target.at); if (dist < 3) { near.push(target); } } return near; }'],
  ['conquestoria/ai-shift-left', 'raw state scan in a perception evaluator', 'src/engine/ai/ai-pirate-response.ts',
    'type MinorCivView = { units: object }; type GameState = { units: object; map: { tiles: object } }; export function rank(state: GameState, view: MinorCivView) { return [view, Object.values(state.units)]; }',
    'type MinorCivView = { units: object }; type GameState = { units: object; map: { tiles: object } }; export function rank(state: GameState, view: MinorCivView) { return [state, Object.values(view.units)]; }'],
  ['conquestoria/ai-shift-left', 'raw tile scan in a perception evaluator', 'src/systems/minor-civ-system.ts',
    'type MinorCivView = { units: object }; type GameState = { units: object; map: { tiles: object } }; export function rank(state: GameState, view: MinorCivView) { return [view, Object.values(state.map.tiles)]; }',
    'type MinorCivView = { units: object }; type GameState = { units: object; map: { tiles: object } }; export function every(state: GameState) { return Object.values(state.map.tiles); }'],
  ['conquestoria/ai-shift-left', 'whole-state clone in the AI', 'src/engine/ai/ai-pirate-response.ts',
    'declare const state: { civilizations: object; units: object; cities: object; map: object; turn: number }; export const copy = structuredClone(state);',
    'declare const state: { civilizations: object; units: object; cities: object; map: object; turn: number }; export const copy = [structuredClone(state.units), { ...state, turn: state.turn + 1 }];'],
  ['conquestoria/ai-shift-left', 'unmarked scheduler snapshot', 'src/engine/ai/ai-round-scheduler.ts',
    'declare const state: { civilizations: object; units: object; cities: object; map: object; turn: number }; export const copy = structuredClone(state);',
    'declare const state: { civilizations: object; units: object; cities: object; map: object; turn: number }; // scheduler-snapshot: each civ plans against it\nexport const copy = structuredClone(state);'],
  ['conquestoria/ai-shift-left', 'per-civ scan inside a candidate loop', 'src/engine/ai/ai-pirate-response.ts',
    'declare function getCivAvailableResources(s: unknown, c: string): string[]; declare const ids: string[]; export const all = ids.map(id => getCivAvailableResources(null, id));',
    'declare function getCivAvailableResources(s: unknown, c: string): string[]; declare const ids: string[]; const owned = getCivAvailableResources(null, "a"); export const all = ids.map(id => owned.includes(id));'],
];

for (const [rule, name, path, invalid, valid] of migratedCases) {
  test(`${name} uses syntax and preserves its allowed paths`, async () => {
    if (invalid) assert.ok((await ruleIds(invalid, path)).includes(rule), `expected ${rule}`);
    if (valid) assert.ok(!(await ruleIds(valid, path)).includes(rule), `unexpected ${rule}`);
  });
}

const adapterCommandCases = [
  ['a command imported by name', "import { createNewGame } from '@/engine/setup/game-state'; export const make = createNewGame;"],
  ['a result object carrying a state', "import { rushBuyActiveProduction } from '@/systems/rush-buy-system'; export const buy = rushBuyActiveProduction;"],
  ['a namespace import', "import * as setup from '@/engine/setup/game-state'; export const all = setup;"],
  ['a dynamic import', "export const load = () => import('@/engine/setup/scenario-builder');"],
  ['a re-export', "export { normalizeLoadedState } from '@/engine/persistence/save-state-normalization';"],
];

test('adapters and src/main.ts may not import a function that returns a new game state', async () => {
  for (const [name, code] of adapterCommandCases) {
    assert.ok((await ruleIds(code, 'src/adapters/ui/city-grid.ts')).includes('conquestoria/adapter-commands'), name);
    assert.ok((await ruleIds(code, 'src/main.ts')).includes('conquestoria/adapter-commands'), `${name}, in main`);
    assert.ok(!(await ruleIds(code, 'src/application/scenario-loader.ts')).includes('conquestoria/adapter-commands'), `${name}, in app`);
  }
  const directMoveMutator = "import { executeUnitMove } from '@/domain/units'; export const go = executeUnitMove;";
  assert.ok((await ruleIds(directMoveMutator, 'src/adapters/ui/city-grid.ts')).includes('conquestoria/adapter-commands'), 'executeUnitMove in UI');
  assert.ok((await ruleIds(directMoveMutator, 'src/main.ts')).includes('conquestoria/adapter-commands'), 'executeUnitMove in main');
  const allowed = [
    "import { getVisibility } from '@/domain/visibility'; export const read = getVisibility;",
    "import type { createNewGame } from '@/engine/setup/game-state'; export type Make = typeof createNewGame;",
    "import { previewMarketOffers } from '@/application/view-models/market-offer-preview'; export const offers = previewMarketOffers;",
  ];
  for (const code of allowed) {
    assert.ok(!(await ruleIds(code, 'src/adapters/ui/city-grid.ts')).includes('conquestoria/adapter-commands'), code);
    assert.ok(!(await ruleIds(code, 'src/main.ts')).includes('conquestoria/adapter-commands'), `${code}, in main`);
  }
});

test('only the round scheduler may mark a whole-state snapshot', async () => {
  const code = 'declare const state: { civilizations: object; units: object; cities: object; map: object };\n'
    + '// scheduler-snapshot: not the scheduler\nexport const copy = structuredClone(state);';
  assert.ok((await ruleIds(code, 'src/engine/ai/ai-pirate-response.ts')).includes('conquestoria/ai-shift-left'));
});

test('legacy simulation seed exceptions identify one existing syntax node at the recorded line', async () => {
  const baseline = readFileSync(resolve(root, '.claude/rng-legacy-baseline.txt'), 'utf8');
  const sites = baseline.split('\n').map(line => line.split('#')[0].trim()).filter(Boolean);
  assert.ok(sites.length);
  for (const site of sites) {
    const [path, line] = site.split(':');
    const code = readFileSync(resolve(root, path), 'utf8');
    assert.ok(!(await ruleIds(code, path)).includes(seeds), site);
    const lines = code.split('\n');
    lines.splice(Number(line) - 1, 0, '');
    assert.ok((await ruleIds(lines.join('\n'), path)).includes(seeds), `${site} must not exempt the next line`);
  }
});

test('#2467 simulation-boundary rejects direct mutator imports (named, aliased, barrel, namespace, dynamic) and direct gameplay writes while allowing read-only selector controls', async () => {
  const rule = 'conquestoria/simulation-boundary';
  const controllerPath = 'src/application/controllers/city-panel-actions-controller.ts';
  const bootstrapPath = 'src/application/bootstrap.ts';
  const uiPath = 'src/adapters/ui/city-grid.ts';
  const mainPath = 'src/main.ts';
  const bridgePath = 'src/application/controllers/command-move-dispatch.ts';

  const forbiddenImportCases = [
    ['named mutator import', "import { setGovernancePolicy } from '@/systems/governance-policy-system'; export const go = setGovernancePolicy;"],
    ['aliased mutator import', "import { executeUnitMove as sneakMove } from '@/domain/units'; export const go = sneakMove;"],
    ['barrel re-export of mutator', "export { setCityLevy } from '@/systems/city-levy-system';"],
    ['namespace import of mutator module', "import * as gov from '@/systems/governance-policy-system'; export const all = gov;"],
    ['dynamic import of mutator module', "export const load = () => import('@/systems/espionage-system');"],
  ];

  for (const [label, code] of forbiddenImportCases) {
    assert.ok((await ruleIds(code, controllerPath)).includes(rule), `controller should reject ${label}`);
    assert.ok((await ruleIds(code, bootstrapPath)).includes(rule), `bootstrap should reject ${label}`);
  }

  const directWriteCases = [
    [
      'direct property write on GameState unit',
      `import type { GameState } from '@/core/types';
      export function hack(state: GameState, id: string) { state.units[id]!.health = 10; }`,
    ],
    [
      'compound assignment on GameState city',
      `import type { GameState } from '@/core/types';
      export function hack(state: GameState, id: string) { state.cities[id]!.population += 1; }`,
    ],
    [
      'delete on GameState record',
      `import type { GameState } from '@/core/types';
      export function hack(state: GameState, id: string) { delete state.units[id]; }`,
    ],
    [
      'in-place array push on GameState queue',
      `import type { GameState } from '@/core/types';
      export function hack(state: GameState, id: string) { state.cities[id]!.productionQueue.push('warrior'); }`,
    ],
    [
      'Object.assign into GameState sub-record',
      `import type { GameState } from '@/core/types';
      export function hack(state: GameState, id: string) { Object.assign(state.units[id]!, { health: 1 }); }`,
    ],
  ];

  for (const [label, code] of directWriteCases) {
    assert.ok((await ruleIds(code, mainPath)).includes(rule), `main.ts should reject ${label}`);
    assert.ok((await ruleIds(code, uiPath)).includes(rule), `UI adapter should reject ${label}`);
    assert.ok((await ruleIds(code, controllerPath)).includes(rule), `migrated controller should reject ${label}`);
  }

  // Ordinary read-only selector controls & canonical command bridge calls must pass cleanly
  const allowedCases = [
    [
      controllerPath,
      `import type { GameState } from '@/core/types';
      import { getGovernancePresentation } from '@/systems/governance-presentation';
      import { previewPlayerUnitDisband } from '@/systems/unit-lifecycle-system';
      export function read(state: GameState, civId: string, unitId: string) {
        return { gov: getGovernancePresentation(state, civId), disband: previewPlayerUnitDisband(state, civId, unitId), hp: state.units[unitId]?.health };
      }`,
    ],
    [
      uiPath,
      `import type { GameState } from '@/core/types';
      import { getVisibility } from '@/domain/visibility';
      export function read(state: GameState, civId: string) {
        return { getVisibility, turn: state.turn, count: Object.keys(state.units).length };
      }`,
    ],
    [
      bridgePath,
      "import { dispatchCommand } from '@/engine/commands'; export const run = dispatchCommand;",
    ],
  ];

  for (const [filePath, code] of allowedCases) {
    assert.ok(!(await ruleIds(code, filePath)).includes(rule), `${filePath} should allow read-only / bridge code`);
  }
});
