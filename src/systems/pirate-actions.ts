import { requireIndex } from '@/kernel/record-entry';
import { fnv1a32CodePointLeadRaw } from '@/kernel/deterministic-hash';
import type { GameState, HexCoord } from '@/core/types';
import { withNotification } from '@/core/notification-log';
import { createEmptyPirateState, type PirateFactionState, type PirateHistoryEntry } from '@/core/pirate-state';
import { isMajorCivOwner } from '@/kernel/owner-kind';
import { calculateCivEconomy } from '@/domain/economy';
import { modifyRelationship } from '@/domain/diplomacy';
import { mapDistance, hexKey, mapNeighbors } from '@/kernel/hex-utils';
import { applyRegionalSuppression } from './pirate-ecology';
import { PIRATE_ACTION_RULES, PIRATE_REBUILD, getPirateBounty, getPirateTributeCost } from './pirate-definitions';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { canSpendUnitAction, removeUnits } from '@/domain/units';
import { getOwnedCityCount, requireMajorCiv, withMajorCiv } from '@/domain/civs';
import { getVisibility, isVisible } from '@/domain/visibility';
import { surviveLethalHitWithGeneTherapy } from '@/systems/gene-therapy-system';
import { isPirateTributeInForce } from '@/systems/pirate-lapse';

export interface PirateActionQuote {
  available: boolean;
  reason: string | null;
  cost: number;
  durationRounds?: number;
}

export type PirateActionEvent =
  | { type: 'tribute-paid'; factionId: string; civId: string; cost: number }
  | { type: 'contract-accepted'; factionId: string; employerId: string; targetId: string; cost: number }
  | { type: 'contract-exposed'; factionId: string; employerId: string; targetId: string }
  | { type: 'enclave-assaulted'; factionId: string; unitId: string; damage: number; counterfireDamage: number }
  | { type: 'faction-destroyed'; factionId: string; destroyedByOwnerId: string | null; bountyAwarded: number };

export interface PirateActionResult {
  ok: boolean;
  state: GameState;
  reason: string | null;
  cost?: number;
  damageToHeadquarters?: number;
  counterfireDamage?: number;
  destroyed?: boolean;
  events: PirateActionEvent[];
}

export interface PirateDemandRefreshResult {
  state: GameState;
  created: boolean;
  reminderDue: boolean;
  reason: string | null;
}

export interface PirateContractRaidResult {
  state: GameState;
  exposed: boolean;
  events: PirateActionEvent[];
}

export interface PirateAssaultPreview {
  available: boolean;
  reason: string | null;
  damageToHeadquarters: number;
  counterfireDamage: number;
  integrityAfter: number;
  attackerHealthAfter: number;
  bounty: number;
}

export interface DestroyPirateFactionInput {
  factionId: string;
  destroyedByOwnerId: string | null;
  reason: Extract<PirateHistoryEntry, { kind: 'destroyed' }>['reason'];
  position?: HexCoord;
}

export interface PirateDestructionResult {
  state: GameState;
  destroyed: boolean;
  bountyAwarded: number;
  events: PirateActionEvent[];
}

function failure(state: GameState, reason: string, cost?: number): PirateActionResult {
  return { ok: false, state, reason, ...(cost === undefined ? {} : { cost }), events: [] };
}

function neighbors(state: GameState, coord: HexCoord): HexCoord[] {
  return mapNeighbors(state.map, coord);
}

function isWater(state: GameState, coord: HexCoord): boolean {
  const terrain = state.map.tiles[hexKey(coord)]?.terrain;
  return terrain === 'coast' || terrain === 'ocean';
}

function isCoastalCity(state: GameState, cityId: string): boolean {
  const city = state.cities[cityId];
  return Boolean(city && neighbors(state, city.position).some(coord => isWater(state, coord)));
}

function addNotification(
  state: GameState,
  civId: string,
  message: string,
  type: 'info' | 'success' | 'warning',
  review: { kind: 'pirate-faction'; factionId: string } | { kind: 'pirate-history'; historyId: string },
): GameState {
  return withNotification(state, civId, { message, type, turn: state.turn, review }).state;
}

function activeTribute(faction: PirateFactionState, civId: string, round: number): boolean {
  return Object.hasOwn(faction.tributeByCiv, civId) && isPirateTributeInForce(requireIndex(faction.tributeByCiv, civId), round);
}

function civGrossGold(state: GameState, civId: string | null | undefined): number {
  if (!civId) return 0;
  const civ = state.civilizations[civId];
  if (!civ || civ.isEliminated) return 0;
  const gross = calculateCivEconomy(state, civId).grossGoldPerTurn;
  return Number.isFinite(gross) ? Math.max(0, gross) : 0;
}

export function getPirateTributeQuote(state: GameState, factionId: string, civId: string): PirateActionQuote {
  const faction = state.pirates?.factions[factionId];
  const civ = state.civilizations[civId];
  const cost = faction ? getPirateTributeCost(faction.behavior, faction.maritimeStage, civGrossGold(state, civId)) : 0;
  if (!faction) return { available: false, reason: 'Pirate faction no longer exists.', cost };
  if (!Number.isFinite(state.turn)) return { available: false, reason: 'Invalid turn state.', cost };
  if (!civ || civ.isEliminated) return { available: false, reason: 'Civilization no longer exists.', cost };
  if (faction.contract) return { available: false, reason: 'This faction is already under contract.', cost };
  if (activeTribute(faction, civId, state.turn)) return { available: false, reason: 'Tribute protection is already active.', cost };
  if (!faction.demandByCiv[civId]) return { available: false, reason: 'This faction has not demanded tribute.', cost };
  if (!Number.isFinite(civ.gold) || civ.gold < cost) return { available: false, reason: `Requires ${cost} gold without creating debt.`, cost };
  return { available: true, reason: null, cost, durationRounds: PIRATE_ACTION_RULES.tributeDurationRounds };
}

export function payPirateTribute(state: GameState, factionId: string, civId: string): PirateActionResult {
  if (!Number.isFinite(state.turn)) return failure(state, 'Invalid turn state.', 0);
  const quote = getPirateTributeQuote(state, factionId, civId);
  if (!quote.available) return failure(state, quote.reason ?? 'Tribute is unavailable.', quote.cost);
  const pirates = state.pirates!;
  const faction = requireIndex(pirates.factions, factionId);
  const demandByCiv = { ...faction.demandByCiv };
  delete demandByCiv[civId];
  const intent = faction.intent?.targetCivId === civId ? null : faction.intent;
  const currentRebuild = Number.isFinite(faction.transitionGuards.rebuildProgress)
    ? Math.max(0, faction.transitionGuards.rebuildProgress!)
    : 0;
  const nextRebuild = Math.min(PIRATE_REBUILD.threshold * 2, currentRebuild + PIRATE_REBUILD.tributeBonus);
  const nextFaction: PirateFactionState = {
    ...faction,
    demandByCiv,
    intent,
    tributeByCiv: {
      ...faction.tributeByCiv,
      [civId]: { paidRound: state.turn, protectedUntilRound: state.turn + PIRATE_ACTION_RULES.tributeDurationRounds },
    },
    transitionGuards: {
      ...faction.transitionGuards,
      rebuildProgress: nextRebuild,
    },
  };
  return {
    ok: true,
    state: {
      ...withMajorCiv(state, civId, current => ({ ...current, gold: current.gold - quote.cost })),
      pirates: { ...pirates, factions: { ...pirates.factions, [factionId]: nextFaction } },
    },
    reason: null,
    cost: quote.cost,
    events: [{ type: 'tribute-paid', factionId, civId, cost: quote.cost }],
  };
}

function applyPirateRebuildSetback(
  state: GameState,
  factionId: string,
  progressPenalty: number,
  cooldownRounds: number,
): GameState {
  const faction = state.pirates?.factions[factionId];
  if (!faction || !Number.isFinite(state.turn)) return state;
  const currentProgress = Number.isFinite(faction.transitionGuards.rebuildProgress)
    ? Math.max(0, faction.transitionGuards.rebuildProgress!)
    : 0;
  const nextProgress = Math.max(0, currentProgress - progressPenalty);
  const existingPause = Number.isFinite(faction.transitionGuards.rebuildPausedUntilRound)
    ? Math.max(0, faction.transitionGuards.rebuildPausedUntilRound!)
    : 0;
  const pausedUntil = Math.max(existingPause, state.turn + cooldownRounds);
  const { rebuildProgress: _prevProgress, ...restGuards } = faction.transitionGuards;
  const nextGuards = {
    ...restGuards,
    ...(nextProgress > 0 ? { rebuildProgress: nextProgress } : {}),
    rebuildPausedUntilRound: pausedUntil,
  };
  return {
    ...state,
    pirates: {
      ...state.pirates!,
      factions: {
        ...state.pirates!.factions,
        [factionId]: { ...faction, transitionGuards: nextGuards },
      },
    },
  };
}

export function recordPirateShipLoss(state: GameState, factionId: string): GameState {
  return applyPirateRebuildSetback(
    state,
    factionId,
    PIRATE_REBUILD.shipLossPenalty,
    PIRATE_REBUILD.shipLossCooldownRounds,
  );
}

export function breakPirateTributeOnAttack(state: GameState, factionId: string, attackerOwnerId: string): GameState {
  const faction = state.pirates?.factions[factionId];
  if (!faction?.tributeByCiv[attackerOwnerId]) return state;
  const tributeByCiv = { ...faction.tributeByCiv };
  delete tributeByCiv[attackerOwnerId];
  return {
    ...state,
    pirates: {
      ...state.pirates!,
      factions: { ...state.pirates!.factions, [factionId]: { ...faction, tributeByCiv } },
    },
  };
}

export function refreshPirateTributeDemand(
  state: GameState,
  factionId: string,
  civId: string,
): PirateDemandRefreshResult {
  const faction = state.pirates?.factions[factionId];
  const civ = state.civilizations[civId];
  if (!faction || !civ || civ.isEliminated || !Number.isFinite(state.turn)) {
    return { state, created: false, reminderDue: false, reason: 'Faction or civilization is unavailable.' };
  }
  if (faction.contract || activeTribute(faction, civId, state.turn)) {
    return { state, created: false, reminderDue: false, reason: 'Tribute cannot be demanded now.' };
  }
  const existing = faction.demandByCiv[civId];
  if (!existing && calculateCivEconomy(state, civId).netGoldPerTurn <= 0) {
    return { state, created: false, reminderDue: false, reason: 'Projected income is not positive.' };
  }
  const lastReminder = existing?.lastReminderRound ?? existing?.demandedRound;
  if (existing
    && lastReminder !== undefined
    && Number.isFinite(lastReminder)
    && Number.isFinite(state.turn)
    && state.turn - lastReminder < PIRATE_ACTION_RULES.demandReminderRounds) {
    return { state, created: false, reminderDue: false, reason: null };
  }
  const quotedCost = getPirateTributeCost(faction.behavior, faction.maritimeStage, civGrossGold(state, civId));
  const record = existing
    ? { ...existing, lastReminderRound: state.turn, quotedCost }
    : {
        demandedRound: state.turn,
        lastReminderRound: state.turn,
        quotedCost,
      };
  return {
    state: {
      ...state,
      pirates: {
        ...state.pirates!,
        factions: {
          ...state.pirates!.factions,
          [factionId]: { ...faction, demandByCiv: { ...faction.demandByCiv, [civId]: record } },
        },
      },
    },
    created: !existing,
    reminderDue: true,
    reason: null,
  };
}

function hasEarnedTargetSighting(state: GameState, employerId: string, targetId: string): boolean {
  const employer = state.civilizations[employerId];
  if (!employer || employer.isEliminated || !(targetId in employer.diplomacy.relationships)) return false;
  const visibility = employer.visibility;
  const knownCoastalCity = Object.values(state.cities).some(city => {
    if (city.owner !== targetId || !isCoastalCity(state, city.id)) return false;
    const tileState = getVisibility(visibility, city.position);
    return tileState !== 'unexplored'
      || visibility.lastSeen?.[hexKey(city.position)]?.city?.owner === targetId;
  });
  if (knownCoastalCity) return true;
  return Object.values(state.units).some(unit =>
    unit.owner === targetId
    && Number.isFinite(unit.health)
    && unit.health > 0
    && !unit.transportId
    && !unit.airBase
    && UNIT_DEFINITIONS[unit.type].domain === 'naval'
    && isVisible(visibility, unit.position),
  );
}

export function getPirateContractQuote(
  state: GameState,
  factionId: string,
  employerId: string,
  targetId: string,
): PirateActionQuote {
  const faction = state.pirates?.factions[factionId];
  const cost = faction
    ? getPirateTributeCost(faction.behavior, faction.maritimeStage, civGrossGold(state, employerId)) * PIRATE_ACTION_RULES.contractCostMultiplier
    : 0;
  const unavailable = (reason: string): PirateActionQuote => ({ available: false, reason, cost, durationRounds: PIRATE_ACTION_RULES.contractDurationRounds });
  if (!faction) return unavailable('Pirate faction no longer exists.');
  if (!Number.isFinite(state.turn)) return unavailable('Invalid turn state.');
  if (faction.maritimeStage < 5 || faction.headquarters.kind !== 'deep-sea-flotilla') {
    return unavailable('Only late-era deep-sea flotillas can be hired.');
  }
  if (faction.contract) return unavailable('This flotilla is already under contract.');
  if (Object.values(faction.tributeByCiv).some(record => isPirateTributeInForce(record, state.turn))) {
    return unavailable('Active tribute protection prevents hiring this faction.');
  }
  const employer = state.civilizations[employerId];
  const target = state.civilizations[targetId];
  if (!employer || employer.isEliminated || !target || employerId === targetId) return unavailable('Select another living major civilization.');
  if (target.isEliminated || getOwnedCityCount(state, targetId) === 0) return unavailable('The selected rival has been eliminated.');
  if (!hasEarnedTargetSighting(state, employerId, targetId)) return unavailable('No known coastal city or naval unit for that rival.');
  if (!Number.isFinite(employer.gold) || employer.gold < cost) return unavailable(`Requires ${cost} gold without creating debt.`);
  return { available: true, reason: null, cost, durationRounds: PIRATE_ACTION_RULES.contractDurationRounds };
}

export function hirePirateFlotilla(
  state: GameState,
  factionId: string,
  employerId: string,
  targetId: string,
): PirateActionResult {
  const quote = getPirateContractQuote(state, factionId, employerId, targetId);
  if (!quote.available) return failure(state, quote.reason ?? 'Contract is unavailable.', quote.cost);
  const pirates = state.pirates!;
  const faction = requireIndex(pirates.factions, factionId);
  const contract = {
    employerId,
    targetId,
    startedRound: state.turn,
    expiresAfterRound: state.turn + PIRATE_ACTION_RULES.contractDurationRounds,
    successfulRaidCount: 0,
    exposed: false,
    exposureResolvedRaidKeys: [],
  };
  return {
    ok: true,
    state: {
      ...withMajorCiv(state, employerId, current => ({ ...current, gold: current.gold - quote.cost })),
      pirates: { ...pirates, factions: { ...pirates.factions, [factionId]: { ...faction, contract, intent: null } } },
    },
    reason: null,
    cost: quote.cost,
    events: [{ type: 'contract-accepted', factionId, employerId, targetId, cost: quote.cost }],
  };
}

function deterministicRoll(seed: string): number {
  let hash = fnv1a32CodePointLeadRaw(seed);
  hash += 0x6D2B79F5;
  let value = hash;
  value = Math.imul(value ^ value >>> 15, value | 1);
  value ^= value + Math.imul(value ^ value >>> 7, value | 61);
  return ((value ^ value >>> 14) >>> 0) / 4294967296;
}

export function recordPirateContractRaid(
  state: GameState,
  factionId: string,
  raidKey: string,
): PirateContractRaidResult {
  const faction = state.pirates?.factions[factionId];
  const contract = faction?.contract;
  if (!faction || !contract || contract.exposureResolvedRaidKeys.includes(raidKey)) {
    return { state, exposed: false, events: [] };
  }
  const exposed = !contract.exposed && deterministicRoll(`${state.gameId}:${state.turn}:${factionId}:${raidKey}`)
    < PIRATE_ACTION_RULES.contractExposureChance;
  const nextContract = {
    ...contract,
    successfulRaidCount: contract.successfulRaidCount + 1,
    exposed: contract.exposed || exposed,
    exposureResolvedRaidKeys: [...contract.exposureResolvedRaidKeys, raidKey],
  };
  let nextState: GameState = {
    ...state,
    pirates: {
      ...state.pirates!,
      factions: { ...state.pirates!.factions, [factionId]: { ...faction, contract: nextContract } },
    },
  };
  if (!exposed) return { state: nextState, exposed: false, events: [] };
  const target = nextState.civilizations[contract.targetId];
  if (target) {
    const relationship = modifyRelationship(
      target.diplomacy,
      contract.employerId,
      PIRATE_ACTION_RULES.contractExposureRelationshipPenalty,
    );
    nextState = withMajorCiv(nextState, contract.targetId, current => ({
      ...current,
      diplomacy: {
        ...relationship,
        events: [...relationship.events, {
          type: 'pirate_contract_exposed', turn: state.turn,
          otherCiv: contract.employerId, weight: PIRATE_ACTION_RULES.contractExposureRelationshipPenalty,
        }],
      },
    }));
  }
  nextState = addNotification(
    nextState,
    contract.targetId,
    `${faction.name}'s employer has been exposed as ${nextState.civilizations[contract.employerId]?.name ?? contract.employerId}.`,
    'warning',
    { kind: 'pirate-faction', factionId },
  );
  nextState = addNotification(
    nextState,
    contract.employerId,
    `Your contract with ${faction.name} has been exposed.`,
    'warning',
    { kind: 'pirate-faction', factionId },
  );
  return {
    state: nextState,
    exposed: true,
    events: [{ type: 'contract-exposed', factionId, employerId: contract.employerId, targetId: contract.targetId }],
  };
}

function assaultUnavailable(reason: string): PirateAssaultPreview {
  return {
    available: false, reason, damageToHeadquarters: 0, counterfireDamage: 0,
    integrityAfter: 0, attackerHealthAfter: 0, bounty: 0,
  };
}

function isExposedEnclave(state: GameState, faction: PirateFactionState): boolean {
  if (faction.headquarters.kind !== 'coastal-enclave') return false;
  const enclavePosition = faction.headquarters.position;
  return !faction.shipIds.some(unitId => {
    const unit = state.units[unitId];
    return unit && Number.isFinite(unit.health) && unit.health > 0 && !unit.transportId && !unit.airBase
      && mapDistance(state.map, unit.position, enclavePosition) <= 1;
  });
}

export function getEnclaveAssaultPreview(state: GameState, factionId: string, unitId: string): PirateAssaultPreview {
  const faction = state.pirates?.factions[factionId];
  const unit = state.units[unitId];
  if (!faction) return assaultUnavailable('Pirate faction no longer exists.');
  if (faction.headquarters.kind !== 'coastal-enclave') return assaultUnavailable('This faction has no coastal enclave.');
  if (!isExposedEnclave(state, faction)) return assaultUnavailable('Clear the enclave defenders first.');
  const unitOwner = unit ? state.civilizations[unit.owner] : undefined;
  if (!unit || !Number.isFinite(unit.health) || unit.health <= 0 || !unitOwner || unitOwner.isEliminated || !isMajorCivOwner(unit.owner)) {
    return assaultUnavailable('Select a major-civilization naval unit.');
  }
  const definition = UNIT_DEFINITIONS[unit.type];
  if (definition.domain !== 'naval' || definition.strength <= 0) return assaultUnavailable('A combat-capable naval unit is required.');
  if (unit.transportId || !isWater(state, unit.position) || mapDistance(state.map, unit.position, faction.headquarters.position) !== 1) {
    return assaultUnavailable('The naval unit must be on adjacent water.');
  }
  // #1807: the one action-points gate — an unspent same-turn Seize grant funds this
  // assault like any other attack form.
  if (!canSpendUnitAction(unit, state.turn)) return assaultUnavailable('The naval unit has already spent its action.');
  const profile = PIRATE_ACTION_RULES.enclaveAssault;
  const safeIntegrity = Number.isFinite(faction.headquarters.integrity) ? Math.max(0, faction.headquarters.integrity) : 0;
  const rawDamage = Math.min(profile.maximumDamage, profile.baseDamage + Math.floor(definition.strength / profile.strengthDivisor));
  const damageToHeadquarters = Math.min(safeIntegrity, rawDamage);
  const counterfireDamage = profile.counterfireByBehavior[faction.behavior];
  return {
    available: true,
    reason: null,
    damageToHeadquarters,
    counterfireDamage,
    integrityAfter: Math.max(0, safeIntegrity - damageToHeadquarters),
    attackerHealthAfter: unit.health - counterfireDamage > 0 || !unit.geneTherapyReady
      ? Math.max(0, unit.health - counterfireDamage)
      : 1,
    bounty: getPirateBounty(faction.behavior, faction.maritimeStage, civGrossGold(state, unit.owner)),
  };
}

export function destroyPirateFaction(state: GameState, input: DestroyPirateFactionInput): PirateDestructionResult {
  const pirates = state.pirates ?? createEmptyPirateState();
  const faction = pirates.factions[input.factionId];
  if (!faction || pirates.history.some(entry => entry.kind === 'destroyed' && entry.factionId === input.factionId)) {
    return { state, destroyed: false, bountyAwarded: 0, events: [] };
  }
  const headquartersPosition = input.position ?? (faction.headquarters.kind === 'coastal-enclave'
    ? faction.headquarters.position
    : state.units[faction.headquarters.flagshipUnitId]?.position);
  const destroyerCiv = input.destroyedByOwnerId ? state.civilizations[input.destroyedByOwnerId] : undefined;
  const majorDestroyer = input.destroyedByOwnerId
    && isMajorCivOwner(input.destroyedByOwnerId)
    && destroyerCiv
    && !destroyerCiv.isEliminated
    ? input.destroyedByOwnerId
    : null;
  const bountyAwarded = majorDestroyer
    ? getPirateBounty(faction.behavior, faction.maritimeStage, civGrossGold(state, majorDestroyer))
    : 0;
  const historyId = `pirate-history-destroyed-${faction.id}`;
  const destroyedEntry: PirateHistoryEntry = {
    id: historyId,
    kind: 'destroyed',
    factionId: faction.id,
    factionName: faction.name,
    round: state.turn,
    headquartersKind: faction.headquarters.kind,
    ...(headquartersPosition ? { lastKnownPosition: headquartersPosition } : {}),
    destroyedByOwnerId: majorDestroyer,
    bountyAwarded,
    reason: input.reason,
  };
  const contractEntry: PirateHistoryEntry[] = faction.contract ? [{
    id: `pirate-history-contract-${faction.id}-${faction.contract.startedRound}`,
    kind: 'contract-resolved',
    factionId: faction.id,
    factionName: faction.name,
    round: state.turn,
    employerId: faction.contract.employerId,
    targetId: faction.contract.targetId,
    exposed: faction.contract.exposed,
    successfulRaidCount: faction.contract.successfulRaidCount,
    outcome: 'faction-destroyed',
  }] : [];
  const knownViewers = new Set([
    ...Object.entries(pirates.intelByCiv)
      .filter(([, intel]) => Boolean(intel[faction.id]))
      .map(([civId]) => civId),
    ...(majorDestroyer ? [majorDestroyer] : []),
  ]);
  const factions = { ...pirates.factions };
  delete factions[faction.id];
  const intelByCiv = Object.fromEntries(Object.entries(pirates.intelByCiv).map(([civId, intel]) => {
    const nextIntel = { ...intel };
    delete nextIntel[faction.id];
    return [civId, nextIntel];
  }));
  const unitIds = new Set(faction.shipIds);
  if (faction.headquarters.kind === 'deep-sea-flotilla') unitIds.add(faction.headquarters.flagshipUnitId);
  let nextState = removeUnits(state, unitIds, { reason: 'destroyed' }).state;
  const updatedDestroyerCiv = majorDestroyer ? requireMajorCiv(nextState.civilizations, majorDestroyer, 'destroyPirateFaction') : null;
  nextState = {
    ...nextState,
    civilizations: majorDestroyer && updatedDestroyerCiv ? {
      ...nextState.civilizations,
      [majorDestroyer]: {
        ...updatedDestroyerCiv,
        gold: (Number.isFinite(updatedDestroyerCiv.gold) ? updatedDestroyerCiv.gold : 0) + bountyAwarded,
      },
    } : nextState.civilizations,
    pirates: { ...pirates, factions, intelByCiv, history: [...pirates.history, ...contractEntry, destroyedEntry] },
  };
  if (headquartersPosition) nextState = applyRegionalSuppression(nextState, headquartersPosition, state.turn);
  for (const civId of knownViewers) {
    nextState = addNotification(
      nextState,
      civId,
      `${faction.name} has been destroyed${bountyAwarded > 0 && civId === majorDestroyer ? `; bounty: ${bountyAwarded} gold.` : '.'}`,
      'success',
      { kind: 'pirate-history', historyId },
    );
  }
  return {
    state: nextState,
    destroyed: true,
    bountyAwarded,
    events: [{ type: 'faction-destroyed', factionId: faction.id, destroyedByOwnerId: majorDestroyer, bountyAwarded }],
  };
}

export function assaultPirateEnclave(state: GameState, factionId: string, unitId: string): PirateActionResult {
  const preview = getEnclaveAssaultPreview(state, factionId, unitId);
  if (!preview.available) return failure(state, preview.reason ?? 'Enclave assault is unavailable.');
  const faction = requireIndex(state.pirates!.factions, factionId);
  const headquarters = faction.headquarters;
  if (headquarters.kind !== 'coastal-enclave') return failure(state, 'This faction has no coastal enclave.');
  const attacker = requireIndex(state.units, unitId);
  const attackerHealth = Math.max(0, attacker.health - preview.counterfireDamage);
  const geneTherapySurvivor = attackerHealth <= 0 ? surviveLethalHitWithGeneTherapy(attacker) : null;
  const nextHeadquarters = { ...headquarters, integrity: preview.integrityAfter };
  let nextState: GameState = {
    ...state,
    units: geneTherapySurvivor
      ? { ...state.units, [unitId]: geneTherapySurvivor }
      : attackerHealth > 0
        ? { ...state.units, [unitId]: { ...attacker, health: attackerHealth, movementPointsLeft: 0, hasMoved: true, hasActed: true } }
        : state.units,
    pirates: {
      ...state.pirates!,
      factions: {
        ...state.pirates!.factions,
        [factionId]: { ...faction, headquarters: nextHeadquarters },
      },
    },
  };
  if (attackerHealth <= 0 && !geneTherapySurvivor) nextState = removeUnits(nextState, [unitId], { reason: 'destroyed' }).state;
  const assaultEvent: PirateActionEvent = {
    type: 'enclave-assaulted', factionId, unitId,
    damage: preview.damageToHeadquarters, counterfireDamage: preview.counterfireDamage,
  };
  if (preview.integrityAfter > 0) {
    nextState = breakPirateTributeOnAttack(nextState, factionId, attacker.owner);
    nextState = applyPirateRebuildSetback(
      nextState,
      factionId,
      PIRATE_REBUILD.enclaveAssaultPenalty,
      PIRATE_REBUILD.enclaveAssaultCooldownRounds,
    );
    return {
      ok: true, state: nextState, reason: null,
      damageToHeadquarters: preview.damageToHeadquarters,
      counterfireDamage: preview.counterfireDamage,
      destroyed: false,
      events: [assaultEvent],
    };
  }
  const destruction = destroyPirateFaction(nextState, {
    factionId,
    destroyedByOwnerId: attacker.owner,
    reason: 'enclave-assault',
    position: headquarters.position,
  });
  nextState = destruction.state;
  return {
    ok: true, state: nextState, reason: null,
    damageToHeadquarters: preview.damageToHeadquarters,
    counterfireDamage: preview.counterfireDamage,
    destroyed: destruction.destroyed,
    events: [assaultEvent, ...destruction.events],
  };
}
