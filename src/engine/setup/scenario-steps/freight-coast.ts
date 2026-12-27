import { requireIndex } from '@/systems/record-entry';
import { createEmptyPirateState } from '@/core/pirate-state';
import type { HexCoord } from '@/kernel/hex';
import { canFoundCityAt } from '@/systems/city-territory-system';
import { hexKey, mapDistance } from '@/kernel/hex-utils';
import { refreshLastSeenPresentationsForCiv } from '@/systems/last-seen-presentation';
import { setMarketProcurementPolicy } from '@/systems/resource-market-offers';
import { resolveWorldAge, TECH_TREE } from '@/systems/tech-definitions';
import { resourceGoodId } from '@/systems/trade-good-definitions';
import { COAST_SITES, getCoastStudySite, type FreightCoast } from './freight-study-sites';
import { ScenarioError, type ScenarioState } from '../scenario-types';
import { applyCityStep } from './city-step';
import { applyUnitStep } from './unit-step';
import { requireMajorCiv } from '@/systems/civilization-liveness';

const BUYER = 'player';
const SELLER = 'ai-1';
const COAL = resourceGoodId('coal');
const STUDY_START_TURN = 100;
const PIRATE_FREE_ROUNDS = 20;

function addInlandTown(state: ScenarioState, owner: string, port: HexCoord, name: string): ScenarioState {
  const site = Object.values(state.map.tiles).find(tile =>
    mapDistance(state.map, port, tile.coord) === 4 && canFoundCityAt(state, tile.coord));
  if (!site) throw new ScenarioError(`No inland settlement site for ${name}`);
  const town = applyCityStep(state, {
    kind: 'city', civId: owner, position: site.coord, overrides: { name, population: 3, idleProduction: 'science' },
  });
  return applyUnitStep(town, { kind: 'unit', civId: owner, position: site.coord, type: 'worker' });
}

export function configureFreightCoast(initial: ScenarioState, coast: FreightCoast): ScenarioState {
  const { home, exportPort, passage, approaches } = COAST_SITES[coast];
  const site = getCoastStudySite(coast);
  const gateKey = hexKey(passage);
  const tiles = {
    ...initial.map.tiles,
    [gateKey]: {
      ...requireIndex(initial.map.tiles, gateKey),
      freightPassage: { id: site.passageId, ownerId: BUYER, open: false, allowedOperatorIds: [], approaches },
    },
  };
  const civilizations = { ...initial.civilizations };
  const earlyTechs = TECH_TREE.filter(tech => tech.era <= 4 && tech.id !== 'natural-philosophy').map(tech => tech.id);
  for (const owner of [BUYER, SELLER]) {
    const civ = requireMajorCiv(civilizations, owner, 'configureFreightCoast');
    civilizations[owner] = {
      ...civ,
      name: owner === BUYER ? 'North Reach' : 'South Reach',
      units: [], cities: [], gold: owner === BUYER ? 80 : 100,
      visibility: { tiles: Object.fromEntries(Object.keys(tiles).map(key => [key, 'visible'])) },
      knownCivilizations: [owner === BUYER ? SELLER : BUYER],
      techState: {
        ...civ.techState,
        completed: [...earlyTechs, 'steam-power', 'scientific-method'],
        currentResearch: 'natural-philosophy',
      },
      // Each side holds its own record naming itself as civA, as `commitTreatyAgreement` writes them (#1995).
      diplomacy: {
        ...civ.diplomacy,
        treaties: [{ type: 'trade_agreement', civA: owner, civB: owner === BUYER ? SELLER : BUYER, turnsRemaining: -1 }],
      },
    };
  }

  let state: ScenarioState = {
    ...initial, turn: STUDY_START_TURN, map: { ...initial.map, tiles }, civilizations,
    // Compare the first voyage on both coasts before pirates can interrupt it.
    pirates: {
      ...createEmptyPirateState(),
      activatedTurn: STUDY_START_TURN,
      nextSpawnCheckTurn: STUDY_START_TURN + PIRATE_FREE_ROUNDS,
    },
    units: {}, cities: {}, minorCivs: {}, tribalVillages: {}, barbarianCamps: {},
    tutorial: { ...initial.tutorial, active: false },
    freightProject: { ownerId: BUYER, homeCityId: site.west, goodId: COAL, buildingId: 'factory' },
    commercePermissions: {
      ...initial.commercePermissions!,
      resourcePolicies: [{ civId: SELLER, goodId: COAL, protectedReserve: 0, partnerCivIds: [BUYER] }],
    },
    materialReservesByCiv: {
      [BUYER]: { balances: {}, reservations: [], incoming: [] },
      [SELLER]: { balances: { [COAL]: { native: 14, imported: 0 } }, reservations: [], incoming: [] },
    },
  };
  state = applyCityStep(state, {
    kind: 'city', civId: BUYER, position: home, overrides: {
      id: site.west, name: 'Greyhaven', population: 5, buildings: ['factory'],
      fuelFallbackBuildingIds: ['factory'], idleProduction: 'science',
    },
  });
  state = applyCityStep(state, {
    kind: 'city', civId: SELLER, position: exportPort, overrides: { id: site.supplier, name: 'Emberport', population: 5 },
  });
  state = addInlandTown(state, BUYER, home, 'Briarfield');
  state = addInlandTown(state, SELLER, exportPort, 'Redwater');
  state = applyUnitStep(state, { kind: 'unit', civId: BUYER, position: home, type: 'naval_trader', overrides: { id: site.trader } });
  // Retain the surveyed chart after normal vision shrinks to the new cities and units.
  state = refreshLastSeenPresentationsForCiv(state, BUYER);
  return setMarketProcurementPolicy({ ...state, era: resolveWorldAge(state) }, BUYER, { maxUnitPrice: 100, treasuryFloor: 30 });
}
