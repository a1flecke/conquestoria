// Renders docs/balance-knobs.md from the live balance constants (#2005). The rules in `.claude/rules/balance-*.md` say
// what a knob is for and what may never change; the values themselves are read from source here, so a rule can never
// quote a stale number. Pinned by tests/systems/balance-knobs-doc.test.ts.
import { CITY_SIEGE_ROLE_MULTIPLIER } from '@/domain/roster/unit-definitions.catalog';
import { MINOR_CIV_ECONOMY_TUNING, MINOR_CIV_POPULATION_CEILING_BY_ERA_BAND } from '@/domain/minor-civs/minor-civ-economy.queries';
import { MINOR_CIV_COALITION_TUNING, MINOR_CIV_REGIONAL_GRIEVANCE_RADIUS } from '@/domain/minor-civs/minor-civ-coalition.queries';
import { MINOR_CIV_LEAGUE_RULES } from '@/domain/minor-civs/minor-civ-league.catalog';
import { GRADUATION_MAX_PER_GAME, MINOR_CIV_GRADUATION_TUNING } from '@/domain/minor-civs/minor-civ-graduation-rules.catalog';
import { GOVERNANCE_POLICY_DEFINITIONS } from '@/domain/governance/governance-policy.catalog';
import { GOVERNOR_LOAD_COST } from '@/domain/governance/governance-capacity.queries';
import { GOVERNOR_REASSIGNMENT_LOCK_TURNS, GOVERNOR_UNREST_RELIEF } from '@/domain/governance/governor.queries';
import {
  NAVAL_ACTION_COST,
  NAVAL_DEPLETED_AT,
  NAVAL_DEPLETED_COMBAT_MULTIPLIER,
  NAVAL_DEPLETED_MOVEMENT_PENALTY,
  NAVAL_EXTENDED_AT,
  NAVAL_EXTENDED_COMBAT_MULTIPLIER,
  NAVAL_HARBOR_RADIUS_BONUS,
  NAVAL_MAX_AWAY_TURNS,
  NAVAL_NEAR_PORT_RECOVERY,
  NAVAL_PORT_RADIUS,
} from '@/domain/units/naval-endurance.queries';
import {
  AIR_DAMAGED_BASE_HP,
  AIR_DEGRADED_BASE_RECOVERY,
  AIR_MAX_STRAIN,
  AIR_MISSION_STRAIN,
  AIR_RECOVERY_PER_ROUND,
  AIR_SPENT_AT,
  AIR_SPENT_COMBAT_MULTIPLIER,
  AIR_WORN_AT,
  AIR_WORN_COMBAT_MULTIPLIER,
} from '@/domain/units/air-readiness.queries';
import {
  CITY_BOMBARDMENT_GARRISON_MITIGATION,
  CITY_BOMBARDMENT_MAX_HP_LOSS_PER_TURN,
  CITY_BOMBARDMENT_REGEN_SUPPRESSION_TURNS,
  CITY_HP_DEFENSE_FLOOR,
  CITY_RETURN_DAMAGE_MAX,
} from '@/domain/combat/city-siege.queries';
import {
  COMBAT_BASE_DAMAGE_MIN,
  COMBAT_BASE_DAMAGE_SPREAD,
  COMBAT_MAX_HIT,
  COMBAT_MAX_STRENGTH_RATIO,
} from '@/domain/combat/combat-damage.queries';
import { COMBAT_FATIGUE_HEAL_MULTIPLIER } from '@/domain/units/healing.queries';
import {
  PROMOTION_CITY_DAMAGE_MULTIPLIER,
  PROMOTION_HUNTER_HEALTH,
  PROMOTION_MEDIC_HEAL,
  PROMOTION_STRENGTH_BONUS,
  PROMOTION_STRENGTH_BONUS_CAP,
} from '@/domain/units/promotions.catalog';
import { VETERANCY_XP_EVEN_FIGHT, VETERANCY_XP_MAX, VETERANCY_XP_MIN } from '@/domain/combat/combat-experience.queries';
import { CITY_BOMBARDMENT_COEFFICIENT } from '@/domain/combat/city-bombardment.commands';
import { STRATEGIC_STRIKE_GARRISON_MITIGATION, STRATEGIC_STRIKE_GARRISON_UNIT_DAMAGE } from '@/systems/strategic-strike-system';
import { CITY_BREACH_ASSAULT_MULTIPLIER } from '@/domain/combat/city-breach.queries';
import { FORFEITED_PRODUCTION_GOLD_RATE, FORFEITED_PRODUCTION_GOLD_TECH } from '@/domain/cities/production-completion.queries';

type Cell = string | number;
type Row = readonly Cell[];

function table(headers: readonly string[], rows: readonly Row[], numeric: readonly boolean[] = []): string {
  const align = headers.map((_, i) => (numeric[i] ? '---:' : '---'));
  const line = (cells: readonly Cell[]) => `| ${cells.map(String).join(' | ')} |`;
  return [line(headers), line(align), ...rows.map(line)].join('\n');
}

function code(name: string): string {
  return `\`${name}\``;
}

function signed(n: number): string {
  return n > 0 ? `+${n}` : n < 0 ? `−${Math.abs(n)}` : '0';
}

function percent(multiplier: number): string {
  return `${signed(Math.round((multiplier - 1) * 100))}%`;
}

function byChallenge<T>(record: Readonly<Record<string, T>>, value: (entry: T) => Cell): string {
  return Object.entries(record).map(([challenge, entry]) => `${value(entry)} (${challenge})`).join(' / ');
}

function section(title: string, source: string, rule: string, body: string): string {
  return `## ${title}\n\nSource: ${source}. Rule: \`.claude/rules/${rule}\`.\n\n${body}\n`;
}

const challenges = Object.keys(MINOR_CIV_ECONOMY_TUNING) as (keyof typeof MINOR_CIV_ECONOMY_TUNING)[];

function minorCivEconomy(): string {
  const postures = Object.keys(MINOR_CIV_ECONOMY_TUNING.standard.caps) as (keyof typeof MINOR_CIV_ECONOMY_TUNING.standard.caps)[];
  const rows = challenges.map(challenge => {
    const t = MINOR_CIV_ECONOMY_TUNING[challenge];
    return [challenge, t.productionMultiplier, t.queueDecisionInterval, t.recoveryTurns, t.pendingSpawnMaxAttempts, ...postures.map(p => t.caps[p])];
  });
  const headers = ['Challenge', 'Production multiplier', 'Queue decision interval (turns)', 'Recovery turns', 'Pending-spawn max attempts', ...postures.map(p => `Unit cap: ${p}`)];
  return section(
    'Minor-civ economy tuning',
    `${code('MINOR_CIV_ECONOMY_TUNING')} (\`src/systems/minor-civ-economy-system.ts\`)`,
    'balance-minor-civ-economy.md',
    `${table(headers, rows, headers.map((_, i) => i > 0))}\n\n`
      + `${code('getMinorCivUnitCap')} adds +1 to the fortifying and mobilizing caps of a militaristic city-state, and never returns less than 1.`,
  );
}

function minorCivPopulation(): string {
  let previous = 0;
  const rows = MINOR_CIV_POPULATION_CEILING_BY_ERA_BAND.map(band => {
    const from = previous + 1;
    const label = band.maxEra === Infinity ? `${from}+` : from === band.maxEra ? `${from}` : `${from}-${band.maxEra}`;
    previous = band.maxEra;
    return [label, band.ceiling];
  });
  return section(
    'Minor-civ population ceiling',
    `${code('MINOR_CIV_POPULATION_CEILING_BY_ERA_BAND')} (\`src/systems/minor-civ-economy-system.ts\`), keyed by ${code('resolveNeutralPressureEra')}`,
    'balance-minor-civ-economy.md',
    table(['Pressure era', 'Population ceiling'], rows, [false, true]),
  );
}

const LEAGUE_MEANING: Readonly<Record<keyof typeof MINOR_CIV_LEAGUE_RULES, string>> = {
  minWorldTurn: 'Earliest world turn a regional compact can form',
  admissionGraceTurns: 'Turns a newly eligible city-state waits before admission',
  minPopulation: 'Population a member needs',
  minBuildings: 'Buildings a member needs',
  radius: 'Hex radius that defines a region',
  minMembers: 'Fewest members a compact can have',
  maxMembers: 'Most members a compact can have',
  maxLeagues: 'Most compacts in one world',
  peacefulScoreBonus: 'Score added once to a settled member\'s legal, nonnegative candidate matching its charter',
  defenseScoreBonus: 'Score added to a settled member\'s legal non-scout land units and walls/barracks once its concern\'s warning delay has passed; replaces the peaceful bonus',
  knownCompactGiftBonus: 'Gift bonus toward a city-state in a compact the giver knows',
};

function minorCivLeague(): string {
  const rows = (Object.keys(MINOR_CIV_LEAGUE_RULES) as (keyof typeof MINOR_CIV_LEAGUE_RULES)[])
    .map(key => [code(key), MINOR_CIV_LEAGUE_RULES[key], LEAGUE_MEANING[key]]);
  return section(
    'Regional compacts',
    `${code('MINOR_CIV_LEAGUE_RULES')} (\`src/systems/minor-civ-league-definitions.ts\`)`,
    'balance-minor-civ-economy.md',
    table(['Knob', 'Value', 'Meaning'], rows, [false, true, false]),
  );
}

function minorCivCoalition(): string {
  const t = MINOR_CIV_COALITION_TUNING;
  const rows: Row[] = [
    [code('MINOR_CIV_REGIONAL_GRIEVANCE_RADIUS'), MINOR_CIV_REGIONAL_GRIEVANCE_RADIUS, 'Radius within which a conquest raises other city-states\' grievance'],
    [code('conquestPressure'), t.conquestPressure, 'Pressure added to every city-state in the radius when a neighbouring city-state is conquered'],
    [code('repeatedConquestPressure'), signed(t.repeatedConquestPressure), `Extra pressure when the same conqueror struck another city-state within ${code('repeatedConquestWindowTurns')}`],
    [code('repeatedConquestWindowTurns'), t.repeatedConquestWindowTurns, 'Window for the repeated-conquest bonus'],
    [code('decayBlockedTurnsAfterConquest'), t.decayBlockedTurnsAfterConquest, 'Turns after a conquest before pressure starts to decay'],
    [code('waryFortifyPressure'), t.waryFortifyPressure, `A ${code('wary')} grievance at or above this makes ${code('evaluateMinorCivEconomyPosture')} fortify`],
    [code('mobilizingPressure'), t.mobilizingPressure, `Grievance status becomes ${code('mobilizing')}`],
    [code('coalitionTalksPressure'), t.coalitionTalksPressure, `Grievance status becomes ${code('coalition-talks')}; also the coalition-candidate threshold`],
    [code("emergencyLevyPressure"), t.emergencyLevyPressure, `Feeds ${code("getMinorCivMobilizationBudget().allowsEmergencyLevy")}`],
    [code('matureRegionPopulation'), t.matureRegionPopulation, 'Total member population that makes a region mature enough for a coalition'],
    [code('matureRegionCombatUnits'), t.matureRegionCombatUnits, 'Or this many living combat units among the members'],
    [code('pressureDecayPerTurn'), byChallenge(t.pressureDecayPerTurn, v => v), 'Pressure lost per turn'],
    [code('coalitionTalksCountdownTurns'), byChallenge(t.coalitionTalksCountdownTurns, v => v), `Turns a ${code('forming')} coalition waits before declaring war`],
  ];
  return section(
    'Regional grievance and coalitions',
    `${code('MINOR_CIV_COALITION_TUNING')} (\`src/systems/minor-civ-coalition-system.ts\`)`,
    'balance-minor-civ-economy.md',
    table(['Knob', 'Value', 'Meaning'], rows, [false, true, false]),
  );
}

const GRADUATION_MEANING: Readonly<Record<keyof (typeof MINOR_CIV_GRADUATION_TUNING)['standard'], string>> = {
  minWorldAge: `${code('resolveWorldAge(state)')} must reach this`,
  minAgeTurns: `Turns since ${code('MinorCivState.foundedTurn')}`,
  populationHeadroom: `Population must be at least ${code('getMinorCivPopulationCeiling')} minus this`,
  minBuildings: 'Buildings in the city',
  baseProbability: 'Chance per cadence turn at graduation score 0',
  maxProbability: 'Chance per cadence turn at graduation score 1',
};

function minorCivGraduation(): string {
  const keys = Object.keys(GRADUATION_MEANING) as (keyof typeof GRADUATION_MEANING)[];
  const rows = keys.map(key => [code(key), ...challenges.map(c => MINOR_CIV_GRADUATION_TUNING[c][key]), GRADUATION_MEANING[key]]);
  return section(
    'City-state graduation',
    `${code('MINOR_CIV_GRADUATION_TUNING')} (\`src/systems/minor-civ-graduation-rules.ts\`)`,
    'balance-city-state-graduation.md',
    `${table(['Knob', ...challenges, 'Meaning'], rows, ['Knob', ...challenges, 'Meaning'].map((_, i) => i > 0 && i <= challenges.length))}\n\n`
      + `At most ${GRADUATION_MAX_PER_GAME} graduations per game (${code('GRADUATION_MAX_PER_GAME')}).`,
  );
}

function governance(): string {
  const policies = GOVERNANCE_POLICY_DEFINITIONS.map(p => [p.name, p.pleases.join(', '), p.angers.join(', '), p.pressureRowLabel, signed(p.pressureAmount), p.loadCost]);
  const governors: Row[] = [
    [code('GOVERNOR_LOAD_COST'), GOVERNOR_LOAD_COST, 'Governance load one assignment consumes'],
    [code('GOVERNOR_UNREST_RELIEF'), GOVERNOR_UNREST_RELIEF, `Flat relief on the governed city, as its own ${code("'Governor'")} unrest row`],
    [code('GOVERNOR_REASSIGNMENT_LOCK_TURNS'), GOVERNOR_REASSIGNMENT_LOCK_TURNS, 'Lock after an assignment or removal, in either direction'],
  ];
  return section(
    'Governance policies and governors',
    `${code('GOVERNANCE_POLICY_DEFINITIONS')} (\`src/systems/governance-policy-definitions.ts\`), \`governance-capacity.ts\`, \`governor-system.ts\``,
    'balance-unrest-and-governance.md',
    `${table(['Policy', 'Pleases', 'Angers', 'Pressure row', 'Amount', 'Load cost'], policies, [false, false, false, false, true, true])}\n\n`
      + table(['Knob', 'Value', 'Meaning'], governors, [false, true, false]),
  );
}

function navalEndurance(): string {
  const rows: Row[] = [
    [`${code('NAVAL_EXTENDED_AT')} / ${code('NAVAL_DEPLETED_AT')}`, `${NAVAL_EXTENDED_AT} / ${NAVAL_DEPLETED_AT}`, 'Rounds away from support before extended / depleted'],
    [code('NAVAL_MAX_AWAY_TURNS'), NAVAL_MAX_AWAY_TURNS, 'Cap, so recovery after any cruise takes a handful of turns'],
    [code('NAVAL_ACTION_COST'), signed(NAVAL_ACTION_COST), 'Extra endurance burned by a round the ship acted'],
    [`${code('NAVAL_PORT_RADIUS')} / ${code('NAVAL_HARBOR_RADIUS_BONUS')}`, `${NAVAL_PORT_RADIUS} / ${signed(NAVAL_HARBOR_RADIUS_BONUS)}`, 'Support range of an own stabilized coastal city; a Harbor adds'],
    [code('NAVAL_NEAR_PORT_RECOVERY'), NAVAL_NEAR_PORT_RECOVERY, 'Recovery per round within range but not in port (none on a round it acted); in port resets to ready'],
    [code('NAVAL_EXTENDED_COMBAT_MULTIPLIER'), NAVAL_EXTENDED_COMBAT_MULTIPLIER, `${percent(NAVAL_EXTENDED_COMBAT_MULTIPLIER)} combat while extended`],
    [code('NAVAL_DEPLETED_COMBAT_MULTIPLIER'), NAVAL_DEPLETED_COMBAT_MULTIPLIER, `${percent(NAVAL_DEPLETED_COMBAT_MULTIPLIER)} combat while depleted`],
    [code('NAVAL_DEPLETED_MOVEMENT_PENALTY'), NAVAL_DEPLETED_MOVEMENT_PENALTY, 'Movement lost while depleted (floor 1)'],
  ];
  return section(
    'Naval endurance',
    '`src/domain/units/naval-endurance.queries.ts`',
    'balance-logistics.md',
    table(['Knob', 'Value', 'Meaning'], rows, [false, true, false]),
  );
}

function airReadiness(): string {
  const strain = Object.entries(AIR_MISSION_STRAIN).map(([mission, n]) => `${mission} ${n}`).join(', ');
  const rows: Row[] = [
    [`${code('AIR_WORN_AT')} / ${code('AIR_SPENT_AT')} / ${code('AIR_MAX_STRAIN')}`, `${AIR_WORN_AT} / ${AIR_SPENT_AT} / ${AIR_MAX_STRAIN}`, 'Strain thresholds and cap'],
    [code('AIR_MISSION_STRAIN'), strain, `Added by the mission executors via ${code('withAirStrain')}; rebase and intercept stance add none and pause recovery`],
    [code('AIR_RECOVERY_PER_ROUND'), AIR_RECOVERY_PER_ROUND, 'Recovery per idle round at a supporting base'],
    [code('AIR_DEGRADED_BASE_RECOVERY'), AIR_DEGRADED_BASE_RECOVERY, `Recovery at a damaged city base (HP below ${code('AIR_DAMAGED_BASE_HP')} = ${AIR_DAMAGED_BASE_HP}) or a carrier on extended operations; a depleted carrier gives none and denies strikes`],
    [code('AIR_WORN_COMBAT_MULTIPLIER'), AIR_WORN_COMBAT_MULTIPLIER, `${percent(AIR_WORN_COMBAT_MULTIPLIER)} combat while worn`],
    [code('AIR_SPENT_COMBAT_MULTIPLIER'), AIR_SPENT_COMBAT_MULTIPLIER, `${percent(AIR_SPENT_COMBAT_MULTIPLIER)} combat while spent; spent cannot strike`],
  ];
  return section(
    'Air readiness',
    '`src/domain/units/air-readiness.queries.ts`',
    'balance-logistics.md',
    table(['Knob', 'Value', 'Meaning'], rows, [false, true, false]),
  );
}

function combatDamage(): string {
  const rows: Row[] = [
    [code('COMBAT_BASE_DAMAGE_MIN'), COMBAT_BASE_DAMAGE_MIN, 'Lowest hit between equals, before the era scale'],
    [code('COMBAT_BASE_DAMAGE_SPREAD'), COMBAT_BASE_DAMAGE_SPREAD, 'Random extra on top of the lowest hit'],
    [code('COMBAT_MAX_STRENGTH_RATIO'), COMBAT_MAX_STRENGTH_RATIO, 'A larger strength advantage adds no damage'],
    [code('COMBAT_MAX_HIT'), COMBAT_MAX_HIT, 'No exchange deals more than this to a unit'],
    [code('CITY_RETURN_DAMAGE_MAX'), CITY_RETURN_DAMAGE_MAX, 'Most one city return hit deals an assaulting unit'],
    [code('COMBAT_FATIGUE_HEAL_MULTIPLIER'), COMBAT_FATIGUE_HEAL_MULTIPLIER, 'Share of the usual healing a unit gets when it fought this turn or last turn (#2343)'],
    [code('VETERANCY_XP_EVEN_FIGHT'), VETERANCY_XP_EVEN_FIGHT, 'XP for defeating a unit of equal base strength (#2345)'],
    [code('VETERANCY_XP_MIN'), VETERANCY_XP_MIN, 'Least XP for defeating a unit that can fight'],
    [code('VETERANCY_XP_MAX'), VETERANCY_XP_MAX, 'Most XP for one kill, before any surprise bonus'],
    [code('PROMOTION_STRENGTH_BONUS'), PROMOTION_STRENGTH_BONUS, 'Strength one matching promotion adds (#2346)'],
    [code('PROMOTION_STRENGTH_BONUS_CAP'), PROMOTION_STRENGTH_BONUS_CAP, 'Most that matching promotions add together'],
    [code('PROMOTION_CITY_DAMAGE_MULTIPLIER'), PROMOTION_CITY_DAMAGE_MULTIPLIER, 'Siegebreaker damage to cities'],
    [code('PROMOTION_MEDIC_HEAL'), PROMOTION_MEDIC_HEAL, 'Extra healing from Field Medic, before the recent-combat slowdown'],
    [code('PROMOTION_HUNTER_HEALTH'), PROMOTION_HUNTER_HEALTH, 'Hunter applies to foes below this health'],
  ];
  return section(
    'Combat damage',
    '`src/systems/combat-damage.ts`, `city-siege-system.ts`',
    'balance-city-assault.md',
    table(['Constant', 'Value', 'Meaning'], rows, [false, true, false]),
  );
}

function cityAssault(): string {
  const rows: Row[] = [
    [code('CITY_HP_DEFENSE_FLOOR'), CITY_HP_DEFENSE_FLOOR, `Assault defense scales as ${CITY_HP_DEFENSE_FLOOR} + ${Math.round((1 - CITY_HP_DEFENSE_FLOOR) * 10) / 10} × hp/100: exactly 1 at full HP, never free`],
    [code('CITY_BOMBARDMENT_COEFFICIENT'), CITY_BOMBARDMENT_COEFFICIENT, `Per-shot damage = strength × health% × ${CITY_BOMBARDMENT_COEFFICIENT}`],
    [code('CITY_BOMBARDMENT_MAX_HP_LOSS_PER_TURN'), CITY_BOMBARDMENT_MAX_HP_LOSS_PER_TURN, `Per city per turn across all attackers and domains, so a siege takes at least ${Math.ceil(99 / CITY_BOMBARDMENT_MAX_HP_LOSS_PER_TURN)} turns`],
    [code('CITY_BOMBARDMENT_GARRISON_MITIGATION'), CITY_BOMBARDMENT_GARRISON_MITIGATION, 'A garrison scales bombardment by this instead of blocking it'],
    [code('STRATEGIC_STRIKE_GARRISON_MITIGATION'), STRATEGIC_STRIKE_GARRISON_MITIGATION, 'Share of current HP and usual gold loss a garrisoned city loses to a strategic strike (#2340)'],
    [code('STRATEGIC_STRIKE_GARRISON_UNIT_DAMAGE'), STRATEGIC_STRIKE_GARRISON_UNIT_DAMAGE, 'Damage to the garrison unit; it never dies to a strike'],
    [code('CITY_BOMBARDMENT_REGEN_SUPPRESSION_TURNS'), CITY_BOMBARDMENT_REGEN_SUPPRESSION_TURNS, 'Turns a bombarded city does not repair'],
    [code('CITY_BREACH_ASSAULT_MULTIPLIER'), CITY_BREACH_ASSAULT_MULTIPLIER, 'The breaching civ\'s land assault strength against a breached city (#939)'],
    [code('CITY_SIEGE_ROLE_MULTIPLIER'), Object.entries(CITY_SIEGE_ROLE_MULTIPLIER).map(([type, value]) => `${type} ×${value}`).join(', '), 'Scales a unit\'s city damage from bombardment and air strikes; unlisted units ×1 (#2339)'],
  ];
  return section(
    'City siege and bombardment',
    '`src/systems/city-siege-system.ts`, `city-bombardment-system.ts`, `city-breach.ts`, `strategic-strike-system.ts`',
    'balance-city-assault.md',
    table(['Constant', 'Value', 'Meaning'], rows, [false, true, false]),
  );
}

function productionOverflow(): string {
  const rows: Row[] = [
    [code('FORFEITED_PRODUCTION_GOLD_TECH'), code(FORFEITED_PRODUCTION_GOLD_TECH), 'Technology that turns forfeited stored production into gold'],
    [code('FORFEITED_PRODUCTION_GOLD_RATE'), FORFEITED_PRODUCTION_GOLD_RATE, 'Gold per forfeited production, floored'],
  ];
  return section(
    'Production overflow',
    '`src/domain/cities/production-completion.queries.ts`',
    'balance-production.md',
    table(['Constant', 'Value', 'Meaning'], rows, [false, true, false]),
  );
}

export function renderBalanceKnobsDoc(): string {
  return [
    '# Balance knobs\n',
    'Generated by `tests/helpers/balance-knobs-report.ts` from the constants in `src/`; pinned by',
    '`tests/systems/balance-knobs-doc.test.ts`. Regenerate with',
    '`UPDATE_BALANCE_KNOBS=1 ./scripts/dev.sh test tests/systems/balance-knobs-doc.test.ts`. Never edit by hand, and never',
    'copy a value from here into a rule: the rules say what a knob is for and what must hold, this file says what it is (#2005).\n',
    minorCivEconomy(),
    minorCivPopulation(),
    minorCivLeague(),
    minorCivCoalition(),
    minorCivGraduation(),
    governance(),
    navalEndurance(),
    airReadiness(),
    combatDamage(),
    cityAssault(),
    productionOverflow(),
  ].join('\n');
}
