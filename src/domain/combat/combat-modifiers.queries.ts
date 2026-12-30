import type { TerrainType } from '@/domain/world';
import type { UnitType } from '@/core/types/unit-type';
import type { CombatModifierFact } from '@/core/types/combat';
import {
  CLASS_COUNTERS,
  type ClassCounter,
  UNIT_CLASS_BY_TYPE,
  UNIT_DEFINITIONS,
  UNIT_MODIFIERS,
} from '@/domain/roster';
import {
  type ActiveNationalProject,
  formatPart,
  getPromotionStrength,
  type ModifierPart,
  type PromotionSituation,
  sourceIsActive,
} from '@/domain/units';

export interface CombatModifierContext {
  completedTechs: readonly string[];
  activeNationalProjects: ActiveNationalProject[];
  fullHP: boolean;
  inFriendlyCity: boolean;
  targetIsCoastalCity?: boolean;
  targetIsCity?: boolean;
  amphibiousAssault?: boolean;
  opponentType: UnitType;
  opponentHealth?: number;
  opponentInFriendlyCity?: boolean;
  targetTerrain?: TerrainType;
  promotion?: PromotionSituation;
}

export interface CombatModifierResult {
  mult: number;
  flat: number;
  parts: ModifierPart[];
  facts: CombatModifierFact[];
}

function modifierFactKey(source: { kind: string; id: string }, factKey?: string): string {
  if (factKey) return factKey;
  if (source.kind === 'tech') return `tech:${source.id}`;
  if (source.kind === 'nationalProject') return `national-project:${source.id}`;
  return `unit:${source.id}`;
}

function counterFactKey(label: string): string {
  return `counter:${label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`;
}

function isRoughGround(terrain: TerrainType | undefined): boolean {
  return terrain === 'forest'
    || terrain === 'hills'
    || terrain === 'jungle'
    || terrain === 'swamp'
    || terrain === 'volcanic'
    || terrain === 'mountain';
}

function isOpenGround(terrain: TerrainType | undefined): boolean {
  return terrain !== undefined && !isRoughGround(terrain) && terrain !== 'ocean' && terrain !== 'coast';
}

/** `attackerType` is the counter unit and `defenderType` its opponent, whichever of the two started the fight. */
function findClassCounter(
  attackerType: UnitType,
  defenderType: UnitType,
  defenderInFriendlyCity: boolean,
): ClassCounter | undefined {
  const defenderClasses = UNIT_CLASS_BY_TYPE[defenderType];
  const defenderDomain = UNIT_DEFINITIONS[defenderType].domain ?? 'land';
  const matchingCounters = CLASS_COUNTERS.filter(counter => {
    if (counter.requiresDefenderInFriendlyCity && !defenderInFriendlyCity) return false;
    if (counter.requiresDefenderDomain && counter.requiresDefenderDomain !== defenderDomain) return false;
    if (counter.defenderTypes && !counter.defenderTypes.includes(defenderType)) return false;
    if (counter.defenderClass && !defenderClasses.includes(counter.defenderClass)) return false;
    if (counter.excludedDefenderClass && defenderClasses.includes(counter.excludedDefenderClass)) return false;
    if (!counter.defenderClass && !counter.excludedDefenderClass) return false;
    if (counter.attackerTypes) {
      if (!counter.attackerTypes.includes(attackerType)) return false;
    } else if (counter.attackerClass) {
      if (!UNIT_CLASS_BY_TYPE[attackerType].includes(counter.attackerClass)) return false;
    } else {
      return false;
    }
    return true;
  });
  matchingCounters.sort((left, right) => Number(Boolean(right.defenderTypes)) - Number(Boolean(left.defenderTypes)));
  return matchingCounters[0];
}

export function getClassCounterMultiplier(
  attackerType: UnitType,
  defenderType: UnitType,
  defenderInFriendlyCity: boolean,
): { multiplier: number; label: string } | undefined {
  const counter = findClassCounter(attackerType, defenderType, defenderInFriendlyCity);
  return counter && { multiplier: counter.multiplier, label: `${counter.label} ×${counter.multiplier}` };
}

// Order documented for the composition lock test (tests/domain/units/unit-modifiers.test.ts):
// modifiers apply after terrain/fortify/civ-bonus multipliers, before MR3 city-defense.
export function getCombatModifier(
  unitType: UnitType,
  role: 'attacker' | 'defender',
  ctx: CombatModifierContext,
): CombatModifierResult {
  let mult = 1;
  let flat = 0;
  const parts: ModifierPart[] = [];
  const facts: CombatModifierFact[] = [];
  const classes = UNIT_CLASS_BY_TYPE[unitType];
  const domain = UNIT_DEFINITIONS[unitType].domain ?? 'land';

  for (const modifier of UNIT_MODIFIERS) {
    if (modifier.effect !== 'combatStrength') continue;

    const scale = sourceIsActive(modifier.source, ctx.completedTechs, ctx.activeNationalProjects, unitType);
    if (scale === undefined) continue;

    if (modifier.unitTypes) {
      if (!modifier.unitTypes.includes(unitType)) continue;
    } else if (modifier.appliesTo) {
      if (!modifier.appliesTo.some(c => classes.includes(c))) continue;
    }

    if (modifier.domain && modifier.domain !== domain) continue;

    const when = modifier.when ?? 'always';
    const value = modifier.mode === 'flat' ? Math.floor(modifier.value * scale) : modifier.value;
    if (when === 'attacking' && role !== 'attacker') {
      facts.push({ key: modifierFactKey(modifier.source, modifier.factKey), label: modifier.label, sourceVisibility: 'owner', operation: modifier.mode, value, outcome: 'ignored', ignoredReason: 'role' });
      continue;
    }
    if (when === 'defending' && role !== 'defender') {
      facts.push({ key: modifierFactKey(modifier.source, modifier.factKey), label: modifier.label, sourceVisibility: 'owner', operation: modifier.mode, value, outcome: 'ignored', ignoredReason: 'role' });
      continue;
    }

    const conditionMet = (modifier.condition !== 'fullHP' || ctx.fullHP)
      && (modifier.condition !== 'inFriendlyCity' || ctx.inFriendlyCity)
      && (modifier.condition !== 'vsCoastalCity' || ctx.targetIsCoastalCity)
      && (modifier.condition !== 'vsCityOrCoastalTarget' || ctx.targetIsCity || ctx.targetTerrain === 'coast')
      && (modifier.condition !== 'amphibiousAssault' || ctx.amphibiousAssault)
      && (modifier.condition !== 'opponentBelow60HP' || (ctx.opponentHealth ?? 100) < 60)
      && (modifier.condition !== 'onOpenGround' || isOpenGround(ctx.targetTerrain))
      && (modifier.condition !== 'onRoughGround' || isRoughGround(ctx.targetTerrain))
      && (!modifier.targetTerrains || (ctx.targetTerrain !== undefined && modifier.targetTerrains.includes(ctx.targetTerrain)));
    if (!conditionMet) {
      facts.push({ key: modifierFactKey(modifier.source, modifier.factKey), label: modifier.label, sourceVisibility: 'owner', operation: modifier.mode, value, outcome: 'ignored', ignoredReason: 'condition' });
      continue;
    }

    if (modifier.mode === 'multiplier') {
      mult *= modifier.value;
      parts.push({ label: formatPart(modifier.label, 'multiplier', modifier.value), kind: 'mult' });
    } else {
      if (value === 0) continue;
      flat += value;
      parts.push({ label: formatPart(modifier.label, 'flat', value), kind: 'flat' });
    }
    facts.push({ key: modifierFactKey(modifier.source, modifier.factKey), label: modifier.label, sourceVisibility: 'owner', operation: modifier.mode, value, outcome: 'applied' });
  }

  const counter = findClassCounter(unitType, ctx.opponentType, ctx.opponentInFriendlyCity ?? false);
  const counterValue = role === 'attacker' ? counter?.multiplier : counter?.defendingMultiplier;
  if (counter && counterValue !== undefined) {
    mult *= counterValue;
    parts.push({ label: `${counter.label} ×${counterValue}`, kind: 'mult' });
    facts.push({ key: counterFactKey(counter.label), label: counter.label, sourceVisibility: 'public', operation: 'multiplier', value: counterValue, outcome: 'applied' });
  }

  const promotion = ctx.promotion && getPromotionStrength(role, ctx.promotion);
  if (promotion) {
    mult *= promotion.multiplier;
    parts.push({ label: promotion.label, kind: 'mult' });
    // 'owner': an enemy's forecast neither counts nor names it (`neutraliseSide`).
    facts.push({ key: 'promotion', label: promotion.label, sourceVisibility: 'owner', operation: 'multiplier', value: promotion.multiplier, outcome: 'applied' });
  }

  return { mult, flat, parts, facts };
}

export function resolveLastStandDefenseBonus(
  unit: { readonly lastStandHold?: { readonly defenseBonusMultiplier: number; readonly expiresTurn: number } },
  currentTurn: number,
): { multiplier: number; label?: string } {
  const hold = unit.lastStandHold;
  if (!hold || !Number.isFinite(currentTurn) || !Number.isFinite(hold.expiresTurn) || currentTurn > hold.expiresTurn) return { multiplier: 1 };
  return { multiplier: hold.defenseBonusMultiplier, label: `Last Stand +${Math.round((hold.defenseBonusMultiplier - 1) * 100)}%` };
}
