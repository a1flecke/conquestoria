/**
 * Named, reusable scenarios (#846). Both Vitest tests and the DEV-only
 * `?scenario=` browser loader (game-session-controller.ts) build from this
 * exact registry via buildScenario -- no duplicate construction path.
 */
import type { ScenarioDefinition } from '@/testing/scenario-types';
import type { FreightCoast } from './freight-study-sites';

function freightCoast(coast: FreightCoast): ScenarioDefinition {
  return {
    name: `freight-coast-${coast}`,
    description: 'A generated midgame coast with a coal supplier and a surveyed passage.',
    seed: `issue-1125-coast-${coast}`,
    base: {
      kind: 'solo',
      config: { civType: 'generic', mapSize: 'small', opponentCount: 1, gameTitle: `Greyhaven Coast ${coast}` },
    },
    steps: [{ kind: 'freight-coast', coast }],
  };
}

function freightReplay(name: string, shortDetour: boolean): ScenarioDefinition {
  return {
    name,
    description: 'A port system with a known freight prospect and an active resource Expedition.',
    seed: 'freight-replay',
    base: {
      kind: 'solo',
      config: { civType: 'generic', mapSize: 'small', opponentCount: 1, gameTitle: 'The Strait' },
    },
    steps: [{ kind: 'freight-replay', shortDetour }],
  };
}

export const SCENARIOS: Record<string, ScenarioDefinition> = {
  'freight-coast-01': freightCoast('01'),
  'freight-coast-08': freightCoast('08'),
  'freight-strait-a': freightReplay('freight-strait-a', false),
  'freight-strait-b': freightReplay('freight-strait-b', true),
  'undefended-enemy-city': {
    name: 'undefended-enemy-city',
    description:
      'Player scout 2 hexes from an undefended AI city while at war -- validates #843 '
      + '(the city blocks movement/is assault-reachable only from direct adjacency, '
      + 'never walked through or treated as reachable from further away).',
    seed: 'scenario-undefended-enemy-city',
    base: {
      kind: 'solo',
      config: { civType: 'generic', mapSize: 'small', opponentCount: 1, gameTitle: 'Undefended Enemy City' },
    },
    steps: [
      { kind: 'terrain', position: { q: 0, r: 0 }, terrain: 'plains' },
      { kind: 'terrain', position: { q: 1, r: 0 }, terrain: 'plains' },
      { kind: 'terrain', position: { q: 2, r: 0 }, terrain: 'plains' },
      { kind: 'terrain', position: { q: 3, r: 0 }, terrain: 'plains' },
      { kind: 'diplomacy', civA: 'player', civB: 'ai-1', status: 'war' },
      { kind: 'unit', civId: 'player', type: 'scout', position: { q: 0, r: 0 } },
      { kind: 'city', civId: 'ai-1', position: { q: 2, r: 0 } },
    ],
  },
  'undefended-barbarian-camp': {
    name: 'undefended-barbarian-camp',
    description:
      'Player unit directly adjacent to an undefended barbarian camp -- validates #845 '
      + '(one-step camp assault; barbarians need no war check per game-systems.md).',
    seed: 'scenario-undefended-barbarian-camp',
    base: {
      kind: 'solo',
      config: { civType: 'generic', mapSize: 'small', opponentCount: 1, gameTitle: 'Undefended Barbarian Camp' },
    },
    steps: [
      { kind: 'terrain', position: { q: 5, r: 5 }, terrain: 'plains' },
      { kind: 'terrain', position: { q: 6, r: 5 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'warrior', position: { q: 5, r: 5 } },
      { kind: 'camp', position: { q: 6, r: 5 } },
    ],
  },
  'submarine-undetected': {
    name: 'submarine-undetected',
    description:
      'Enemy submarine sits offshore with no player detector nearby -- validates #542 '
      + '(concealed submarines are neither rendered, selectable, nor targetable).',
    seed: 'scenario-submarine-undetected',
    base: {
      kind: 'solo',
      config: { civType: 'generic', mapSize: 'small', opponentCount: 1, gameTitle: 'Submarine Undetected' },
    },
    steps: [
      { kind: 'terrain', position: { q: 0, r: 0 }, terrain: 'ocean' },
      { kind: 'terrain', position: { q: 5, r: 5 }, terrain: 'plains' },
      { kind: 'diplomacy', civA: 'player', civB: 'ai-1', status: 'war' },
      { kind: 'unit', civId: 'player', type: 'warrior', position: { q: 5, r: 5 } },
      { kind: 'unit', civId: 'ai-1', type: 'submarine', position: { q: 0, r: 0 } },
    ],
  },
  'helicopter-air-assault-basic': {
    name: 'helicopter-air-assault-basic',
    description:
      'Player Infantry standing in a Helicopter Base city with an available Attack '
      + 'Helicopter, plus a legal in-range landing tile -- opens directly into a state '
      + 'where the Air Assault action can be exercised manually (#543 Phase 2).',
    seed: 'scenario-helicopter-air-assault-basic',
    base: {
      kind: 'solo',
      config: { civType: 'generic', mapSize: 'small', opponentCount: 1, gameTitle: 'Helicopter Air Assault' },
    },
    steps: [
      { kind: 'terrain', position: { q: 0, r: 0 }, terrain: 'plains' },
      { kind: 'terrain', position: { q: 1, r: 1 }, terrain: 'plains' },
      { kind: 'tech', civId: 'player', techIds: ['helicopter-warfare'] },
      { kind: 'city', civId: 'player', position: { q: 0, r: 0 }, overrides: { id: 'heli-city', buildings: ['helicopter_base'] } },
      { kind: 'unit', civId: 'player', type: 'attack_helicopter', position: { q: 0, r: 0 }, overrides: { airBase: { kind: 'city', cityId: 'heli-city' } } },
      // Based air units don't occupy ground stacking slots in the real game
      // (unit-occupancy.ts skips isBasedAirUnit units) -- this scenario
      // builder's plain per-tile occupancy guard doesn't know that
      // exemption, so the second unit on this tile needs `unsafe: true`.
      { kind: 'unit', civId: 'player', type: 'infantry', position: { q: 0, r: 0 }, unsafe: true },
    ],
  },
  'destroyer-sonar-detection': {
    name: 'destroyer-sonar-detection',
    description:
      'Same geometry as submarine-undetected, but with a player Destroyer 2 hexes from '
      + 'the enemy submarine -- validates #542\'s destroyer ASW specialization (range-2 '
      + 'detection reveals a submarine that ordinary adjacency would miss).',
    seed: 'scenario-destroyer-sonar-detection',
    base: {
      kind: 'solo',
      config: { civType: 'generic', mapSize: 'small', opponentCount: 1, gameTitle: 'Destroyer Sonar Detection' },
    },
    steps: [
      { kind: 'terrain', position: { q: 0, r: 0 }, terrain: 'ocean' },
      { kind: 'terrain', position: { q: 1, r: 0 }, terrain: 'ocean' },
      { kind: 'terrain', position: { q: 2, r: 0 }, terrain: 'ocean' },
      { kind: 'diplomacy', civA: 'player', civB: 'ai-1', status: 'war' },
      { kind: 'unit', civId: 'player', type: 'destroyer', position: { q: 2, r: 0 } },
      { kind: 'unit', civId: 'ai-1', type: 'submarine', position: { q: 0, r: 0 } },
    ],
  },
  'carrier-air-wing-basic': {
    name: 'carrier-air-wing-basic',
    description:
      'Player Carrier hosting a mixed air wing (a ready Maritime Patrol Aircraft and an '
      + 'already-acted Naval Strike Aircraft), plus a hostile submarine within Patrol '
      + 'range but not adjacent -- opens directly into a state where the Air Wing roster '
      + 'panel, the Patrol button, and a live patrol reveal can all be exercised manually '
      + '(#582).',
    seed: 'scenario-carrier-air-wing-basic',
    base: {
      kind: 'solo',
      config: { civType: 'generic', mapSize: 'small', opponentCount: 1, gameTitle: 'Carrier Air Wing' },
    },
    steps: [
      { kind: 'terrain', position: { q: 0, r: 0 }, terrain: 'ocean' },
      { kind: 'terrain', position: { q: 4, r: 0 }, terrain: 'ocean' },
      { kind: 'tech', civId: 'player', techIds: ['carrier-warfare', 'radar-systems'] },
      { kind: 'diplomacy', civA: 'player', civB: 'ai-1', status: 'war' },
      { kind: 'unit', civId: 'player', type: 'carrier', position: { q: 0, r: 0 }, overrides: { id: 'carrier-1' } },
      // Based air units don't occupy ground stacking slots in the real game
      // (unit-occupancy.ts skips isBasedAirUnit units) -- same exemption as
      // helicopter-air-assault-basic's own comment; this builder's plain
      // per-tile occupancy guard needs unsafe: true for both.
      { kind: 'unit', civId: 'player', type: 'maritime_patrol_aircraft', position: { q: 0, r: 0 }, unsafe: true, overrides: { id: 'patrol-1', airBase: { kind: 'carrier', unitId: 'carrier-1' } } },
      { kind: 'unit', civId: 'player', type: 'naval_strike_aircraft', position: { q: 0, r: 0 }, unsafe: true, overrides: { id: 'strike-1', airBase: { kind: 'carrier', unitId: 'carrier-1' }, hasActed: true } },
      { kind: 'unit', civId: 'ai-1', type: 'submarine', position: { q: 4, r: 0 } },
    ],
  },
  'great-general-abilities-basic': {
    name: 'great-general-abilities-basic',
    description:
      'Player Great General with full command charges, a battered escort warrior within '
      + 'command range (degraded supply, low HP -- eligible for Rally, and already acted so '
      + 'eligible for Seize the Moment) -- opens directly into a state where the command '
      + 'panel, Rally, Seize the Moment, and Last Stand can all be exercised manually (#544 MR4).',
    seed: 'scenario-great-general-abilities-basic',
    base: {
      kind: 'solo',
      config: { civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 'Great General Abilities' },
    },
    steps: [
      { kind: 'terrain', position: { q: 0, r: 0 }, terrain: 'plains' },
      { kind: 'terrain', position: { q: 1, r: 0 }, terrain: 'plains' },
      {
        kind: 'unit', civId: 'player', type: 'great_general', position: { q: 0, r: 0 },
        overrides: { id: 'demo-general', generalDefinitionId: 'gen_caesar' },
      },
      {
        kind: 'unit', civId: 'player', type: 'warrior', position: { q: 1, r: 0 },
        overrides: {
          id: 'demo-escort', health: 45, hasActed: true, hasMoved: true, movementPointsLeft: 0,
          landSupply: { state: 'degraded', hostileUnsupportedTurns: 3, suppliedTurnsSinceRecovery: 0 },
        },
      },
    ],
  },
  'great-general-ai-command': {
    name: 'great-general-ai-command',
    description:
      'AI civ (ai-1) owns a Great General with a battered, out-of-supply ally within command '
      + 'range -- ending the human turn should show the AI Rally that ally during its own round '
      + '(#544 MR5). Manual verification: end turn, then inspect ally-1 via the unit panel or '
      + 'decision-trace UI for a health/supply-stage improvement. Includes a player capital so '
      + 'ending the turn does not trigger an immediate domination win/loss for either side '
      + '(checkDominationVictory: the civ founds nothing until its settler acts, so a scenario '
      + 'with only one founded city hands the other civ an instant, unrelated win).',
    seed: 'scenario-great-general-ai-command',
    base: {
      kind: 'solo',
      config: { civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 'Great General AI Command' },
    },
    steps: [
      { kind: 'city', civId: 'player', position: { q: 0, r: 0 } },
      { kind: 'terrain', position: { q: 10, r: 10 }, terrain: 'plains' },
      { kind: 'terrain', position: { q: 11, r: 10 }, terrain: 'plains' },
      {
        kind: 'unit', civId: 'ai-1', type: 'great_general', position: { q: 10, r: 10 },
        overrides: { id: 'ai-demo-general', generalDefinitionId: 'gen_ramesses' },
      },
      {
        kind: 'unit', civId: 'ai-1', type: 'warrior', position: { q: 11, r: 10 },
        overrides: {
          id: 'ai-demo-ally', health: 40,
          landSupply: { state: 'severe', hostileUnsupportedTurns: 5, suppliedTurnsSinceRecovery: 0 },
        },
      },
    ],
  },

  'png-sprite-spike': {
    name: 'png-sprite-spike',
    description:
      'Visual-review harness for PNG spritesheet units (scripts/sprite-puppet): a player Horseman and Cavalry '
      + '(PNG) next to a Beast Handler and Knight (SVG) for side-by-side scale and style, '
      + 'plus an AI Horseman so the civ tint can be compared, and (#621) the eight painted military units (rifleman, '
      + 'machine gunner, tank, biplane, observation balloon, ironclad, pre-dreadnought, submarine). Select a unit and move it to see the '
      + 'walk cycle; attack the AI unit to see the attack row. Includes a player city and an AI '
      + 'city so ending the turn does not trigger an instant domination result.',
    seed: 'scenario-png-sprite-spike',
    base: {
      kind: 'solo',
      config: { civType: 'generic', mapSize: 'small', opponentCount: 1, gameTitle: 'PNG Sprite Spike' },
    },
    steps: [
      { kind: 'terrain', position: { q: 0, r: 0 }, terrain: 'plains' },
      { kind: 'terrain', position: { q: 1, r: 0 }, terrain: 'plains' },
      { kind: 'terrain', position: { q: 2, r: 0 }, terrain: 'plains' },
      { kind: 'terrain', position: { q: 3, r: 0 }, terrain: 'plains' },
      { kind: 'terrain', position: { q: 4, r: 0 }, terrain: 'plains' },
      { kind: 'terrain', position: { q: 0, r: 1 }, terrain: 'grassland' },
      { kind: 'terrain', position: { q: 1, r: 1 }, terrain: 'grassland' },
      { kind: 'terrain', position: { q: 2, r: 1 }, terrain: 'grassland' },
      { kind: 'terrain', position: { q: 3, r: 1 }, terrain: 'grassland' },
      { kind: 'terrain', position: { q: 4, r: 1 }, terrain: 'grassland' },
      { kind: 'terrain', position: { q: 0, r: 2 }, terrain: 'plains' },
      { kind: 'terrain', position: { q: 4, r: 2 }, terrain: 'plains' },
      { kind: 'tech', civId: 'player', techIds: ['horseback-riding', 'tactics'] },
      { kind: 'city', civId: 'player', position: { q: 0, r: 2 } },
      { kind: 'city', civId: 'ai-1', position: { q: 4, r: 2 } },
      { kind: 'unit', civId: 'player', type: 'horseman', position: { q: 1, r: 1 } },
      { kind: 'unit', civId: 'player', type: 'beast_handler', position: { q: 2, r: 1 } },
      { kind: 'unit', civId: 'player', type: 'cavalry', position: { q: 3, r: 1 } },
      { kind: 'unit', civId: 'player', type: 'knight', position: { q: 1, r: 0 } },
      { kind: 'unit', civId: 'ai-1', type: 'horseman', position: { q: 3, r: 0 } },
      // #621 military visual identity: the eight painted PNG units, land/air on plains, ships on a water row
      { kind: 'terrain', position: { q: 0, r: 3 }, terrain: 'ocean' },
      { kind: 'terrain', position: { q: 1, r: 3 }, terrain: 'ocean' },
      { kind: 'terrain', position: { q: 2, r: 3 }, terrain: 'ocean' },
      { kind: 'terrain', position: { q: 3, r: 3 }, terrain: 'ocean' },
      { kind: 'terrain', position: { q: 1, r: 2 }, terrain: 'plains' },
      { kind: 'terrain', position: { q: 2, r: 2 }, terrain: 'plains' },
      { kind: 'terrain', position: { q: 3, r: 2 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'rifleman', position: { q: 0, r: 0 } },
      { kind: 'unit', civId: 'player', type: 'machine_gunner', position: { q: 2, r: 0 } },
      { kind: 'unit', civId: 'player', type: 'tank', position: { q: 1, r: 2 } },
      { kind: 'unit', civId: 'player', type: 'biplane', position: { q: 2, r: 2 } },
      { kind: 'unit', civId: 'player', type: 'observation_balloon', position: { q: 3, r: 2 } },
      { kind: 'unit', civId: 'player', type: 'ironclad', position: { q: 0, r: 3 } },
      { kind: 'unit', civId: 'player', type: 'pre_dreadnought', position: { q: 1, r: 3 } },
      { kind: 'unit', civId: 'player', type: 'submarine', position: { q: 2, r: 3 } },
      { kind: 'diplomacy', civA: 'player', civB: 'ai-1', status: 'war' },
    ],
  },

  'strip-units-showcase': {
    name: 'strip-units-showcase',
    description:
      'Visual-review harness for #1627 (painted strip units): a player Spearman at full health and a player Archer at '
      + '30 HP (damage tier 2) side by side, an AI Spearman to fight, a Tank, Horseman, Biplane and Ironclad each at full '
      + 'health and at 30 HP, a full-health Cavalry, Rifleman, Machine Gunner and Pre-dreadnought, and a player city and an AI city so ending the turn '
      + 'does not trigger an instant domination result. Select a unit and move it to see the walk, attack the AI unit to see '
      + 'the attack, hit and defeat clips, and open the city panel to see the production icons.',
    seed: 'scenario-strip-units-showcase',
    base: {
      kind: 'solo',
      config: { civType: 'generic', mapSize: 'small', opponentCount: 1, gameTitle: 'Strip Units Showcase' },
    },
    steps: [
      { kind: 'terrain', position: { q: 0, r: 0 }, terrain: 'plains' },
      { kind: 'terrain', position: { q: 1, r: 0 }, terrain: 'plains' },
      { kind: 'terrain', position: { q: 2, r: 0 }, terrain: 'plains' },
      { kind: 'terrain', position: { q: 3, r: 0 }, terrain: 'plains' },
      { kind: 'terrain', position: { q: 4, r: 0 }, terrain: 'plains' },
      { kind: 'terrain', position: { q: 0, r: 1 }, terrain: 'grassland' },
      { kind: 'terrain', position: { q: 1, r: 1 }, terrain: 'grassland' },
      { kind: 'terrain', position: { q: 2, r: 1 }, terrain: 'grassland' },
      { kind: 'terrain', position: { q: 3, r: 1 }, terrain: 'grassland' },
      { kind: 'terrain', position: { q: 4, r: 1 }, terrain: 'grassland' },
      { kind: 'terrain', position: { q: 0, r: 2 }, terrain: 'plains' },
      { kind: 'terrain', position: { q: 4, r: 2 }, terrain: 'plains' },
      { kind: 'tech', civId: 'player', techIds: ['stone-weapons', 'bronze-working', 'archery'] },
      { kind: 'city', civId: 'player', position: { q: 0, r: 2 } },
      { kind: 'city', civId: 'ai-1', position: { q: 4, r: 2 } },
      { kind: 'unit', civId: 'player', type: 'spearman', position: { q: 1, r: 1 }, overrides: { id: 'showcase-spearman' } },
      { kind: 'unit', civId: 'player', type: 'archer', position: { q: 2, r: 1 }, overrides: { id: 'showcase-archer', health: 30 } },
      { kind: 'unit', civId: 'ai-1', type: 'spearman', position: { q: 3, r: 1 }, overrides: { id: 'showcase-enemy-spearman' } },
      // #1627 task 9: the four units that have a painted puppet sheet and a drawn strip, each at full health and at 30 HP
      // (damage tier 2), land and air on the plains row, ships on a water row
      { kind: 'terrain', position: { q: 0, r: 3 }, terrain: 'ocean' },
      { kind: 'terrain', position: { q: 1, r: 3 }, terrain: 'ocean' },
      { kind: 'unit', civId: 'player', type: 'tank', position: { q: 0, r: 0 }, overrides: { id: 'showcase-tank' } },
      { kind: 'unit', civId: 'player', type: 'tank', position: { q: 1, r: 0 }, overrides: { id: 'showcase-tank-hurt', health: 30 } },
      { kind: 'unit', civId: 'player', type: 'horseman', position: { q: 2, r: 0 }, overrides: { id: 'showcase-horseman' } },
      { kind: 'unit', civId: 'player', type: 'horseman', position: { q: 3, r: 0 }, overrides: { id: 'showcase-horseman-hurt', health: 30 } },
      { kind: 'unit', civId: 'player', type: 'cavalry', position: { q: 4, r: 1 }, overrides: { id: 'showcase-cavalry' } },
      { kind: 'terrain', position: { q: 1, r: 2 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'rifleman', position: { q: 1, r: 2 }, overrides: { id: 'showcase-rifleman' } },
      { kind: 'terrain', position: { q: 2, r: 2 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'machine_gunner', position: { q: 2, r: 2 }, overrides: { id: 'showcase-machine-gunner' } },
      { kind: 'unit', civId: 'player', type: 'biplane', position: { q: 4, r: 0 }, overrides: { id: 'showcase-biplane' } },
      { kind: 'unit', civId: 'player', type: 'biplane', position: { q: 0, r: 1 }, overrides: { id: 'showcase-biplane-hurt', health: 30 } },
      { kind: 'unit', civId: 'player', type: 'ironclad', position: { q: 0, r: 3 }, overrides: { id: 'showcase-ironclad' } },
      { kind: 'unit', civId: 'player', type: 'ironclad', position: { q: 1, r: 3 }, overrides: { id: 'showcase-ironclad-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 2, r: 3 }, terrain: 'ocean' },
      { kind: 'unit', civId: 'player', type: 'pre_dreadnought', position: { q: 2, r: 3 }, overrides: { id: 'showcase-pre-dreadnought' } },
      { kind: 'terrain', position: { q: 3, r: 3 }, terrain: 'ocean' },
      { kind: 'unit', civId: 'player', type: 'submarine', position: { q: 3, r: 3 }, overrides: { id: 'showcase-submarine' } },
      { kind: 'terrain', position: { q: 3, r: 2 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'observation_balloon', position: { q: 3, r: 2 }, overrides: { id: 'showcase-observation-balloon' } },
      { kind: 'terrain', position: { q: 0, r: 4 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'cannon', position: { q: 0, r: 4 }, overrides: { id: 'showcase-cannon' } },
      { kind: 'terrain', position: { q: 1, r: 4 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'cannon', position: { q: 1, r: 4 }, overrides: { id: 'showcase-cannon-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 2, r: 4 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'artillery', position: { q: 2, r: 4 }, overrides: { id: 'showcase-artillery' } },
      { kind: 'terrain', position: { q: 3, r: 4 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'artillery', position: { q: 3, r: 4 }, overrides: { id: 'showcase-artillery-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 4, r: 4 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'grenadier', position: { q: 4, r: 4 }, overrides: { id: 'showcase-grenadier' } },
      { kind: 'terrain', position: { q: 0, r: 5 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'grenadier', position: { q: 0, r: 5 }, overrides: { id: 'showcase-grenadier-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 1, r: 5 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'marine', position: { q: 1, r: 5 }, overrides: { id: 'showcase-marine' } },
      { kind: 'terrain', position: { q: 2, r: 5 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'marine', position: { q: 2, r: 5 }, overrides: { id: 'showcase-marine-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 3, r: 5 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'infantry', position: { q: 3, r: 5 }, overrides: { id: 'showcase-infantry' } },
      { kind: 'terrain', position: { q: 4, r: 5 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'infantry', position: { q: 4, r: 5 }, overrides: { id: 'showcase-infantry-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 5, r: 5 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'paratrooper', position: { q: 5, r: 5 }, overrides: { id: 'showcase-paratrooper' } },
      { kind: 'terrain', position: { q: 6, r: 5 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'paratrooper', position: { q: 6, r: 5 }, overrides: { id: 'showcase-paratrooper-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 7, r: 5 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'mechanized_infantry', position: { q: 7, r: 5 }, overrides: { id: 'showcase-mechanized-infantry' } },
      { kind: 'terrain', position: { q: 8, r: 5 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'mechanized_infantry', position: { q: 8, r: 5 }, overrides: { id: 'showcase-mechanized-infantry-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 9, r: 5 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'swordsman', position: { q: 9, r: 5 }, overrides: { id: 'showcase-swordsman' } },
      { kind: 'terrain', position: { q: 10, r: 5 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'swordsman', position: { q: 10, r: 5 }, overrides: { id: 'showcase-swordsman-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 11, r: 5 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'warrior', position: { q: 11, r: 5 }, overrides: { id: 'showcase-warrior' } },
      { kind: 'terrain', position: { q: 12, r: 5 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'warrior', position: { q: 12, r: 5 }, overrides: { id: 'showcase-warrior-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 13, r: 5 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'axeman', position: { q: 13, r: 5 }, overrides: { id: 'showcase-axeman' } },
      { kind: 'terrain', position: { q: 14, r: 5 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'axeman', position: { q: 14, r: 5 }, overrides: { id: 'showcase-axeman-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 0, r: 6 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'pikeman', position: { q: 0, r: 6 }, overrides: { id: 'showcase-pikeman' } },
      { kind: 'terrain', position: { q: 1, r: 6 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'pikeman', position: { q: 1, r: 6 }, overrides: { id: 'showcase-pikeman-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 2, r: 6 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'musketeer', position: { q: 2, r: 6 }, overrides: { id: 'showcase-musketeer' } },
      { kind: 'terrain', position: { q: 3, r: 6 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'musketeer', position: { q: 3, r: 6 }, overrides: { id: 'showcase-musketeer-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 4, r: 6 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'crossbowman', position: { q: 4, r: 6 }, overrides: { id: 'showcase-crossbowman' } },
      { kind: 'terrain', position: { q: 5, r: 6 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'crossbowman', position: { q: 5, r: 6 }, overrides: { id: 'showcase-crossbowman-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 6, r: 6 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'scout', position: { q: 6, r: 6 }, overrides: { id: 'showcase-scout' } },
      { kind: 'terrain', position: { q: 7, r: 6 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'scout', position: { q: 7, r: 6 }, overrides: { id: 'showcase-scout-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 8, r: 6 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'knight', position: { q: 8, r: 6 }, overrides: { id: 'showcase-knight' } },
      { kind: 'terrain', position: { q: 9, r: 6 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'knight', position: { q: 9, r: 6 }, overrides: { id: 'showcase-knight-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 10, r: 6 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'cuirassier', position: { q: 10, r: 6 }, overrides: { id: 'showcase-cuirassier' } },
      { kind: 'terrain', position: { q: 11, r: 6 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'cuirassier', position: { q: 11, r: 6 }, overrides: { id: 'showcase-cuirassier-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 12, r: 6 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'war_elephant', position: { q: 12, r: 6 }, overrides: { id: 'showcase-war-elephant' } },
      { kind: 'terrain', position: { q: 13, r: 6 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'war_elephant', position: { q: 13, r: 6 }, overrides: { id: 'showcase-war-elephant-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 14, r: 6 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'worker', position: { q: 14, r: 6 }, overrides: { id: 'showcase-worker' } },
      { kind: 'terrain', position: { q: 0, r: 7 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'worker', position: { q: 0, r: 7 }, overrides: { id: 'showcase-worker-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 3, r: 7 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'settler', position: { q: 3, r: 7 }, overrides: { id: 'showcase-settler' } },
      { kind: 'terrain', position: { q: 4, r: 7 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'settler', position: { q: 4, r: 7 }, overrides: { id: 'showcase-settler-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 5, r: 7 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'missionary', position: { q: 5, r: 7 }, overrides: { id: 'showcase-missionary' } },
      { kind: 'terrain', position: { q: 6, r: 7 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'missionary', position: { q: 6, r: 7 }, overrides: { id: 'showcase-missionary-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 7, r: 7 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'propagandist', position: { q: 7, r: 7 }, overrides: { id: 'showcase-propagandist' } },
      { kind: 'terrain', position: { q: 8, r: 7 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'propagandist', position: { q: 8, r: 7 }, overrides: { id: 'showcase-propagandist-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 9, r: 7 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'great_general', position: { q: 9, r: 7 }, overrides: { id: 'showcase-great-general' } },
      { kind: 'terrain', position: { q: 10, r: 7 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'great_general', position: { q: 10, r: 7 }, overrides: { id: 'showcase-great-general-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 11, r: 7 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'catapult', position: { q: 11, r: 7 }, overrides: { id: 'showcase-catapult' } },
      { kind: 'terrain', position: { q: 12, r: 7 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'catapult', position: { q: 12, r: 7 }, overrides: { id: 'showcase-catapult-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 1, r: 7 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'trebuchet', position: { q: 1, r: 7 }, overrides: { id: 'showcase-trebuchet' } },
      { kind: 'terrain', position: { q: 13, r: 7 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'trebuchet', position: { q: 13, r: 7 }, overrides: { id: 'showcase-trebuchet-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 15, r: 7 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'ballista', position: { q: 15, r: 7 }, overrides: { id: 'showcase-ballista' } },
      { kind: 'terrain', position: { q: 14, r: 7 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'ballista', position: { q: 14, r: 7 }, overrides: { id: 'showcase-ballista-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 16, r: 7 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'armored_car', position: { q: 16, r: 7 }, overrides: { id: 'showcase-armored-car' } },
      { kind: 'terrain', position: { q: 0, r: 8 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'armored_car', position: { q: 0, r: 8 }, overrides: { id: 'showcase-armored-car-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 2, r: 8 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'anti_tank_gun', position: { q: 2, r: 8 }, overrides: { id: 'showcase-anti-tank-gun' } },
      { kind: 'terrain', position: { q: 3, r: 8 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'anti_tank_gun', position: { q: 3, r: 8 }, overrides: { id: 'showcase-anti-tank-gun-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 4, r: 8 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'mobile_aa', position: { q: 4, r: 8 }, overrides: { id: 'showcase-mobile-aa' } },
      { kind: 'terrain', position: { q: 5, r: 8 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'mobile_aa', position: { q: 5, r: 8 }, overrides: { id: 'showcase-mobile-aa-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 6, r: 8 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'main_battle_tank', position: { q: 6, r: 8 }, overrides: { id: 'showcase-main-battle-tank' } },
      { kind: 'terrain', position: { q: 7, r: 8 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'main_battle_tank', position: { q: 7, r: 8 }, overrides: { id: 'showcase-main-battle-tank-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 8, r: 8 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'rocket_artillery', position: { q: 8, r: 8 }, overrides: { id: 'showcase-rocket-artillery' } },
      { kind: 'terrain', position: { q: 9, r: 8 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'rocket_artillery', position: { q: 9, r: 8 }, overrides: { id: 'showcase-rocket-artillery-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 10, r: 8 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'chariot', position: { q: 10, r: 8 }, overrides: { id: 'showcase-chariot' } },
      { kind: 'terrain', position: { q: 11, r: 8 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'chariot', position: { q: 11, r: 8 }, overrides: { id: 'showcase-chariot-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 12, r: 8 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'merchant_wagon', position: { q: 12, r: 8 }, overrides: { id: 'showcase-merchant-wagon' } },
      { kind: 'terrain', position: { q: 13, r: 8 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'merchant_wagon', position: { q: 13, r: 8 }, overrides: { id: 'showcase-merchant-wagon-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 14, r: 8 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'caravan', position: { q: 14, r: 8 }, overrides: { id: 'showcase-caravan' } },
      { kind: 'terrain', position: { q: 15, r: 8 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'caravan', position: { q: 15, r: 8 }, overrides: { id: 'showcase-caravan-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 15, r: 5 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'exosuit_infantry', position: { q: 15, r: 5 }, overrides: { id: 'showcase-exosuit-infantry' } },
      { kind: 'terrain', position: { q: 15, r: 6 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'exosuit_infantry', position: { q: 15, r: 6 }, overrides: { id: 'showcase-exosuit-infantry-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 8, r: 3 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'shadow_warden', position: { q: 8, r: 3 }, overrides: { id: 'showcase-shadow-warden' } },
      { kind: 'terrain', position: { q: 9, r: 3 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'shadow_warden', position: { q: 9, r: 3 }, overrides: { id: 'showcase-shadow-warden-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 10, r: 3 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'beast_handler', position: { q: 10, r: 3 }, overrides: { id: 'showcase-beast-handler' } },
      { kind: 'terrain', position: { q: 11, r: 3 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'beast_handler', position: { q: 11, r: 3 }, overrides: { id: 'showcase-beast-handler-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 5, r: 3 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'rogue_handler', position: { q: 5, r: 3 }, overrides: { id: 'showcase-rogue-handler' } },
      { kind: 'terrain', position: { q: 6, r: 3 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'rogue_handler', position: { q: 6, r: 3 }, overrides: { id: 'showcase-rogue-handler-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 7, r: 3 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'cyber_unit', position: { q: 7, r: 3 }, overrides: { id: 'showcase-cyber-unit' } },
      { kind: 'terrain', position: { q: 7, r: 4 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'cyber_unit', position: { q: 7, r: 4 }, overrides: { id: 'showcase-cyber-unit-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 8, r: 4 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'drone_controller', position: { q: 8, r: 4 }, overrides: { id: 'showcase-drone-controller' } },
      { kind: 'terrain', position: { q: 9, r: 4 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'drone_controller', position: { q: 9, r: 4 }, overrides: { id: 'showcase-drone-controller-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 5, r: 4 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'spy_scout', position: { q: 5, r: 4 }, overrides: { id: 'showcase-spy-scout' } },
      { kind: 'terrain', position: { q: 6, r: 4 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'spy_scout', position: { q: 6, r: 4 }, overrides: { id: 'showcase-spy-scout-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 8, r: 2 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'spy_informant', position: { q: 8, r: 2 }, overrides: { id: 'showcase-spy-informant' } },
      { kind: 'terrain', position: { q: 9, r: 2 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'spy_informant', position: { q: 9, r: 2 }, overrides: { id: 'showcase-spy-informant-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 10, r: 2 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'spy_agent', position: { q: 10, r: 2 }, overrides: { id: 'showcase-spy-agent' } },
      { kind: 'terrain', position: { q: 11, r: 2 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'spy_agent', position: { q: 11, r: 2 }, overrides: { id: 'showcase-spy-agent-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 12, r: 2 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'spy_operative', position: { q: 12, r: 2 }, overrides: { id: 'showcase-spy-operative' } },
      { kind: 'terrain', position: { q: 12, r: 3 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'spy_operative', position: { q: 12, r: 3 }, overrides: { id: 'showcase-spy-operative-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 13, r: 2 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'spy_intelligence_officer', position: { q: 13, r: 2 }, overrides: { id: 'showcase-spy-intelligence-officer' } },
      { kind: 'terrain', position: { q: 13, r: 3 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'spy_intelligence_officer', position: { q: 13, r: 3 }, overrides: { id: 'showcase-spy-intelligence-officer-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 14, r: 2 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'spy_station_chief', position: { q: 14, r: 2 }, overrides: { id: 'showcase-spy-station-chief' } },
      { kind: 'terrain', position: { q: 14, r: 3 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'spy_station_chief', position: { q: 14, r: 3 }, overrides: { id: 'showcase-spy-station-chief-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 15, r: 2 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'spy_hacker', position: { q: 15, r: 2 }, overrides: { id: 'showcase-spy-hacker' } },
      { kind: 'terrain', position: { q: 15, r: 3 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'spy_hacker', position: { q: 15, r: 3 }, overrides: { id: 'showcase-spy-hacker-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 16, r: 2 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'scout_hound', position: { q: 16, r: 2 }, overrides: { id: 'showcase-scout-hound' } },
      { kind: 'terrain', position: { q: 16, r: 3 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'scout_hound', position: { q: 16, r: 3 }, overrides: { id: 'showcase-scout-hound-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 17, r: 2 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'war_hound', position: { q: 17, r: 2 }, overrides: { id: 'showcase-war-hound' } },
      { kind: 'terrain', position: { q: 17, r: 3 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'war_hound', position: { q: 17, r: 3 }, overrides: { id: 'showcase-war-hound-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 2, r: 7 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'rogue_elephant', position: { q: 18, r: 2 }, overrides: { id: 'showcase-rogue-elephant' } },
      { kind: 'terrain', position: { q: 18, r: 3 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'rogue_elephant', position: { q: 18, r: 3 }, overrides: { id: 'showcase-rogue-elephant-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 1, r: 8 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'beast_wolf', position: { q: 1, r: 8 }, overrides: { id: 'showcase-beast-wolf' } },
      { kind: 'terrain', position: { q: 0, r: 9 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'beast_wolf', position: { q: 0, r: 9 }, overrides: { id: 'showcase-beast-wolf-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 1, r: 9 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'beast_boar', position: { q: 1, r: 9 }, overrides: { id: 'showcase-beast-boar' } },
      { kind: 'terrain', position: { q: 2, r: 9 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'beast_boar', position: { q: 2, r: 9 }, overrides: { id: 'showcase-beast-boar-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 3, r: 9 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'beast_basilisk', position: { q: 3, r: 9 }, overrides: { id: 'showcase-beast-basilisk' } },
      { kind: 'terrain', position: { q: 4, r: 9 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'beast_basilisk', position: { q: 4, r: 9 }, overrides: { id: 'showcase-beast-basilisk-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 5, r: 9 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'beast_dragon', position: { q: 5, r: 9 }, overrides: { id: 'showcase-beast-dragon' } },
      { kind: 'terrain', position: { q: 6, r: 9 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'beast_dragon', position: { q: 6, r: 9 }, overrides: { id: 'showcase-beast-dragon-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 7, r: 9 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'beast_roc', position: { q: 7, r: 9 }, overrides: { id: 'showcase-beast-roc' } },
      { kind: 'terrain', position: { q: 8, r: 9 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'beast_roc', position: { q: 8, r: 9 }, overrides: { id: 'showcase-beast-roc-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 9, r: 9 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'beast_hydra', position: { q: 9, r: 9 }, overrides: { id: 'showcase-beast-hydra' } },
      { kind: 'terrain', position: { q: 10, r: 9 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'beast_hydra', position: { q: 10, r: 9 }, overrides: { id: 'showcase-beast-hydra-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 11, r: 9 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'beast_sea_serpent', position: { q: 11, r: 9 }, overrides: { id: 'showcase-beast-sea-serpent' } },
      { kind: 'terrain', position: { q: 12, r: 9 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'beast_sea_serpent', position: { q: 12, r: 9 }, overrides: { id: 'showcase-beast-sea-serpent-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 13, r: 9 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'beast_wurm', position: { q: 13, r: 9 }, overrides: { id: 'showcase-beast-wurm' } },
      { kind: 'terrain', position: { q: 14, r: 9 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'beast_wurm', position: { q: 14, r: 9 }, overrides: { id: 'showcase-beast-wurm-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 0, r: 10 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'beast_stampede_herd', position: { q: 0, r: 10 }, overrides: { id: 'showcase-beast-stampede-herd' } },
      { kind: 'terrain', position: { q: 1, r: 10 }, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'beast_stampede_herd', position: { q: 1, r: 10 }, overrides: { id: 'showcase-beast-stampede-herd-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 4, r: 3 }, terrain: 'ocean' },
      { kind: 'unit', civId: 'player', type: 'galley', position: { q: 4, r: 3 }, overrides: { id: 'showcase-galley' } },
      { kind: 'terrain', position: { q: 2, r: 10 }, terrain: 'ocean' },
      { kind: 'unit', civId: 'player', type: 'galley', position: { q: 2, r: 10 }, overrides: { id: 'showcase-galley-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 3, r: 10 }, terrain: 'ocean' },
      { kind: 'unit', civId: 'player', type: 'trireme', position: { q: 3, r: 10 }, overrides: { id: 'showcase-trireme' } },
      { kind: 'terrain', position: { q: 4, r: 10 }, terrain: 'ocean' },
      { kind: 'unit', civId: 'player', type: 'trireme', position: { q: 4, r: 10 }, overrides: { id: 'showcase-trireme-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 5, r: 10 }, terrain: 'ocean' },
      { kind: 'unit', civId: 'player', type: 'pirate_galley', position: { q: 5, r: 10 }, overrides: { id: 'showcase-pirate-galley' } },
      { kind: 'terrain', position: { q: 6, r: 10 }, terrain: 'ocean' },
      { kind: 'unit', civId: 'player', type: 'pirate_galley', position: { q: 6, r: 10 }, overrides: { id: 'showcase-pirate-galley-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 7, r: 10 }, terrain: 'ocean' },
      { kind: 'unit', civId: 'player', type: 'carrack', position: { q: 7, r: 10 }, overrides: { id: 'showcase-carrack' } },
      { kind: 'terrain', position: { q: 8, r: 10 }, terrain: 'ocean' },
      { kind: 'unit', civId: 'player', type: 'carrack', position: { q: 8, r: 10 }, overrides: { id: 'showcase-carrack-hurt', health: 30 } },
      { kind: 'terrain', position: { q: 9, r: 10 }, terrain: 'ocean' },
      { kind: 'unit', civId: 'player', type: 'galleon', position: { q: 9, r: 10 }, overrides: { id: 'showcase-galleon' } },
      { kind: 'terrain', position: { q: 10, r: 10 }, terrain: 'ocean' },
      { kind: 'unit', civId: 'player', type: 'galleon', position: { q: 10, r: 10 }, overrides: { id: 'showcase-galleon-hurt', health: 30 } },
      { kind: 'diplomacy', civA: 'player', civB: 'ai-1', status: 'war' },
    ],
  },

  'fort-citadel-visuals-712': {
    name: 'fort-citadel-visuals-712',
    description:
      'Visual-review harness for #712: a player coastal city that already holds Walls, a '
      + 'Coastal Battery and a Bunker (open the city panel to see both bespoke building '
      + 'sprites), plus two Workers on guaranteed land beside it and the Fortresses + '
      + 'Fortification Engineering techs pre-granted. Manual steps: select each Worker, choose '
      + '"Build Fort", then end the turn ~5 times — the finished markers render as Citadels '
      + '(Fortification Engineering is granted; the plain Fort silhouette is on the contact '
      + 'sheet at docs/reviews/assets/issue-712/sprite-preview.html). 4000 gold is provided so '
      + 'the buildings can also be rush-bought in a second, settler-founded city. Includes a '
      + 'player capital + war target so ending the turn does not trigger an instant '
      + 'domination result.',
    seed: 'scenario-fort-citadel-visuals-712',
    base: {
      kind: 'solo',
      config: { civType: 'generic', mapSize: 'small', opponentCount: 1, gameTitle: 'Fort / Citadel Visuals 712' },
    },
    steps: [
      { kind: 'terrain', position: { q: 0, r: 0 }, terrain: 'grassland' },
      { kind: 'terrain', position: { q: 2, r: 2 }, terrain: 'grassland' },
      { kind: 'terrain', position: { q: 1, r: 2 }, terrain: 'plains' },
      { kind: 'terrain', position: { q: 3, r: 2 }, terrain: 'plains' },
      { kind: 'terrain', position: { q: 2, r: 3 }, terrain: 'ocean' },
      { kind: 'terrain', position: { q: 3, r: 3 }, terrain: 'coast' },
      { kind: 'tech', civId: 'player', techIds: ['fortresses', 'fortification-engineering', 'naval-armor', 'reinforced-concrete'] },
      { kind: 'gold', civId: 'player', amount: 4000 },
      { kind: 'city', civId: 'player', position: { q: 0, r: 0 } },
      {
        kind: 'city', civId: 'player', position: { q: 2, r: 2 },
        overrides: { buildings: ['walls', 'coastal_battery', 'bunker'] },
      },
      { kind: 'unit', civId: 'player', type: 'worker', position: { q: 1, r: 2 } },
      { kind: 'unit', civId: 'player', type: 'worker', position: { q: 3, r: 2 } },
      { kind: 'diplomacy', civA: 'player', civB: 'ai-1', status: 'war' },
    ],
  },
};
