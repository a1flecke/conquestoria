import { owned } from './owned-state';
import { fixtureValue } from './fixture-value';
import { expect } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import type { GameState } from '@/core/types';
import { getNotificationsForPlayer } from '@/core/notification-log';
import { Camera } from '@/application/view-models/camera';
import { drawCities } from '@/adapters/renderer/city-renderer';
import { drawUnits } from '@/adapters/renderer/unit-renderer';
import { buildUnitMapPresentations } from '@/adapters/renderer/unit-map-presentation';
import { projectMapRenderView } from '@/application/view-models/map-render-view';
import { calculateProjectedCityYields } from '@/domain/cities/city-output.queries';
import { calculateCivEconomy, formatGoldHudText } from '@/domain/economy/economy.queries';
import { calculateCivResearchOutput } from '@/domain/economy/research-output.queries';
import { buildStrategicAssessment } from '@/systems/strategic-assessment';
import { buildCouncilAgenda } from '@/systems/council-system';
import { getCivilizationStatusForViewer } from '@/domain/civs/civilization-status.view';
import { projectLegacyVictoryHubForViewer } from '@/systems/legacy-victory-presentation';
import { projectDominationProgressForViewer } from '@/systems/domination-presentation';
import { getPirateWatersPresentation } from '@/systems/pirate-presentation';
import { AdvisorSystem, SESSION_SHOWN_TIPS } from '@/application/advisor-system';
import { perturbHiddenStateForViewer } from './hidden-state';
import { expectViewerSafety } from './viewer-safety';

// Record arguments and paint changes, since an identical call count can still reveal a name or health.
function drawOperations(state: GameState, viewer: string) {
  const operations: unknown[] = [];
  const ctx = new Proxy<Record<string, unknown>>({
    operations, globalAlpha: 1, measureText: (text: string) => ({ width: text.length * 7 }),
  }, {
    get(target, key: string) {
      if (key in target) return target[key];
      return (...args: unknown[]) => {
        operations.push([key, ...args]);
        if (key.endsWith('Gradient')) return {
          addColorStop: (offset: number, color: string) => operations.push(['stop', offset, color]),
        };
      };
    },
    set(target, key: string, value) {
      operations.push([key, typeof value === 'object' ? 'gradient' : value]);
      target[key] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  const camera = new Camera();
  camera.setViewport(state.map.width * 120, state.map.height * 100);
  camera.centerOn({ q: Math.floor(state.map.width / 2), r: Math.floor(state.map.height / 2) });
  const view = projectMapRenderView(state, undefined, { viewerId: viewer });
  drawCities(ctx, view, camera);
  drawUnits(ctx, view, camera);
  return operations;
}

function advice(state: GameState) {
  const original = [...SESSION_SHOWN_TIPS];
  const bus = new EventBus();
  const messages: unknown[] = [];
  bus.on('advisor:message', message => messages.push(message));
  bus.on('tutorial:step', step => messages.push(step));
  try {
    SESSION_SHOWN_TIPS.clear();
    // Observe one delivery without publishing its bookkeeping into either world.
    new AdvisorSystem(bus, () => {}).check(state);
    return messages;
  } finally {
    SESSION_SHOWN_TIPS.clear();
    original.forEach(id => SESSION_SHOWN_TIPS.add(id));
  }
}

function project(state: GameState) {
  const viewer = state.currentPlayer;
  const civ = state.civilizations[viewer];
  const economy = calculateCivEconomy(state, viewer);
  return {
    hud: {
      gold: formatGoldHudText(economy, fixtureValue(civ).gold),
      science: calculateCivResearchOutput(state, viewer).finalScience,
      yields: fixtureValue(civ).cities.map(id => calculateProjectedCityYields(state, id)),
      status: getCivilizationStatusForViewer(state, viewer),
    },
    advisor: advice(state),
    assessment: buildStrategicAssessment(state, viewer),
    council: buildCouncilAgenda(state, viewer),
    victory: projectLegacyVictoryHubForViewer(state, viewer),
    domination: projectDominationProgressForViewer(state, viewer),
    pirates: getPirateWatersPresentation(state, viewer),
    notifications: state.notificationLog ? getNotificationsForPlayer(state.notificationLog, viewer) : [],
    units: buildUnitMapPresentations(projectMapRenderView(state, undefined, { viewerId: viewer }), new Set(), null),
    operations: drawOperations(state, viewer),
  };
}

export function checkSeatPrivacy(state: GameState, context: string) {
  const viewers = state.hotSeat?.players.filter(p => p.isHuman).map(p => p.slotId) ?? [state.currentPlayer];
  expect(viewers.length).toBeGreaterThan(0);
  for (const viewer of viewers) {
    const world = { ...state, currentPlayer: viewer };
    const label = context + ' seat ' + viewer;
    // Isolate each treasury so changes to multiple civilizations cannot cancel each other out.
    const treasury = (id: string) => ({
      label: id + ' treasury',
      apply(s: GameState) { owned(s.civilizations, id).gold += 4321; },
    });
    expectViewerSafety({
      name: label,
      project: (s: GameState, id) => formatGoldHudText(calculateCivEconomy(s, id), fixtureValue(s.civilizations[id]).gold),
    }, {
      world, viewerId: viewer,
      hidden: Object.keys(world.civilizations).filter(id => id !== viewer).map(treasury),
      earned: [treasury(viewer)],
    });
    const { perturbed, stats } = perturbHiddenStateForViewer(world, viewer, {
      mutateForeignCivInternals: true, varyHiddenArmor: true,
    });
    expect(Object.values(stats).some(count => count > 0), label).toBe(true);
    const baseline = project(world);
    const changed = project(perturbed);
    if (baseline.units.length > 0) expect(baseline.operations.length, label).toBeGreaterThan(0);
    for (const key of Object.keys(baseline) as Array<keyof typeof baseline>) {
      expect(changed[key], label + ' ' + key).toEqual(baseline[key]);
    }
    // Earned control: the same treasury change must be visible to its owner.
    const own = owned(perturbed.civilizations, viewer);
    own.gold += 4321;
    expect(formatGoldHudText(calculateCivEconomy(perturbed, viewer), own.gold), label).not.toBe(baseline.hud.gold);
    // A seat can still be looking for a place to settle.
    const [capitalId] = own.cities;
    const capital = capitalId === undefined ? undefined : perturbed.cities[capitalId];
    if (capital) {
      owned(perturbed.cities, capital.id).name += ' (renamed)';
      expect(drawOperations(perturbed, viewer), label + ' visible city name').not.toEqual(changed.operations);
    }
  }
}
