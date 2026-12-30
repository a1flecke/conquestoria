import { requireIndex } from '@/kernel/record-entry';
import type { City, GameState, Religion } from '@/core/types';
import type { AiGameState } from '@/core/types/ai';
import type { CommandOutcome, PendingEvent } from '@/kernel/event-bus';
import { hexKey, mapNeighbors } from '@/kernel/hex-utils';
import { canGarrisonCity } from '@/systems/faction-unrest-model';
import {
  LOYALTY_BASE_TICK, LOYALTY_THRESHOLD_BY_CHALLENGE, FERVOR_MULTIPLIER,
  AMBIENT_FAITH_DRIFT_PER_TURN, AMBIENT_FAITH_DRIFT_CAP,
} from '@/systems/religion-definitions';
import { resolveOpponentChallenge } from '@/domain/civs';
import { modifyRelationship } from '@/domain/diplomacy';
import { peacefullyAbsorbMinorCiv } from '@/systems/minor-civ-system';
import { minorCivQuestTransitionEvents } from '@/systems/quest-chain-system';

export interface ForeignFaithPressure {
  religion: Religion;
  pressuringCivId: string;
}

function isEliminatedOrMissingCiv(
  state: Partial<Pick<GameState, 'civilizations'>>,
  civId: string,
): boolean {
  const civs = state.civilizations;
  if (!civs) return false;
  const civ = civs[civId];
  return !civ || Boolean(civ.isEliminated);
}

// Shared adjacency + faith-mismatch check, used both by the loyalty track (AI/minor-civ
// cities, via isLoyaltyTrackEligible) and the human-immunity "Foreign faith pressure"
// unrest row (human-owned cities, via faction-system.ts) -- see #593 MR6.
export function getForeignFaithPressure(state: GameState, cityId: string): ForeignFaithPressure | null {
  const city = state.cities[cityId];
  if (!city) return null;
  const faith = state.cityFaith?.[cityId];
  if (!faith) return null;
  const religion = state.religions?.[faith.religionId];
  if (!religion || religion.ownerCivId === city.owner) return null;
  if (isEliminatedOrMissingCiv(state, religion.ownerCivId)) return null;

  const bordersPressuringTerritory = city.ownedTiles.some(coord =>
    mapNeighbors(state.map, coord).some(n => state.map.tiles[hexKey(n)]?.owner === religion.ownerCivId),
  );
  if (!bordersPressuringTerritory) return null;

  return { religion, pressuringCivId: religion.ownerCivId };
}

// #593 MR6: "Humans NEVER flip" -- human-owned cities are never tracked here, no matter
// how strong the foreign faith pressure. Their sustained pressure surfaces instead as
// the "Foreign faith pressure" unrest row (faction-system.ts getUnrestPressureBreakdown).
export function isLoyaltyTrackEligible(state: GameState, cityId: string): ForeignFaithPressure | null {
  const city = state.cities[cityId];
  if (!city) return null;
  if (state.civilizations[city.owner]?.isHuman) return null;
  if (state.civilizations[city.owner]?.isEliminated || state.minorCivs[city.owner]?.isDestroyed) return null;
  return getForeignFaithPressure(state, cityId);
}

export function getLoyaltyThreshold(state: Pick<AiGameState, 'opponentChallenge'>): number {
  return LOYALTY_THRESHOLD_BY_CHALLENGE[resolveOpponentChallenge(state)];
}

// Garrison pauses (0), Fervor multiplies (floored), temple halves whatever tick results
// (floored) -- applied in that order: base -> Fervor -> temple. Matches issue #593's
// worked examples: 10 -> Fervor 12 -> temple 6; 10 -> temple 5 (no Fervor).
export function getLoyaltyTickAmount(state: GameState, city: City, religion: Religion): number {
  if (canGarrisonCity(city.id, state)) return 0;
  let tick = LOYALTY_BASE_TICK;
  if (religion.boon === 'fervor') tick = Math.floor(tick * FERVOR_MULTIPLIER);
  if (city.buildings.includes('temple')) tick = Math.floor(tick / 2);
  return tick;
}

export function setLoyaltyPoints(
  state: GameState,
  cityId: string,
  toCivId: string,
  points: number,
  sinceOwnerId: string,
): GameState {
  if (!Number.isFinite(points) || points < 0) return state;
  const faith = state.cityFaith?.[cityId];
  if (!faith) return state;
  return {
    ...state,
    cityFaith: { ...state.cityFaith, [cityId]: { ...faith, loyaltyProgress: { toCivId, points, sinceOwnerId } } },
  };
}

export function clearLoyaltyProgress(state: GameState, cityId: string): GameState {
  const faith = state.cityFaith?.[cityId];
  if (!faith?.loyaltyProgress) return state;
  const { loyaltyProgress: _removed, ...rest } = faith;
  return { ...state, cityFaith: { ...state.cityFaith, [cityId]: rest } };
}

// -25 mirrors the flip_loyalty spy mission's bilateral penalty (#524 MR2a,
// espionage-system.ts, -30); slightly milder since a religious defection is a
// consequence of sustained ambient pressure, not an active hostile spy operation.
const DEFECTION_RELATIONSHIP_PENALTY = -25;

export function executeLoyaltyDefection(
  state: GameState,
  cityId: string,
  pressuringCivId: string,
  transferCityOwnership?: (state: GameState, cityId: string, newOwnerId: string, turn: number) => GameState,
): CommandOutcome<GameState> {
  const city = state.cities[cityId];
  const pressuringOwner = state.civilizations[pressuringCivId];
  if (!city || city.owner === pressuringCivId || !pressuringOwner || pressuringOwner.isEliminated) {
    return { state, events: [] };
  }
  const fromCivId = city.owner;
  if (
    state.civilizations[fromCivId]?.isHuman
    || state.civilizations[fromCivId]?.isEliminated
    || state.minorCivs[fromCivId]?.isDestroyed
  ) return { state, events: [] };

  let next = state;
  const events: PendingEvent[] = [];
  if (next.minorCivs[fromCivId]) {
    const result = peacefullyAbsorbMinorCiv(next, fromCivId, pressuringCivId);
    next = result.state;
    events.push(...minorCivQuestTransitionEvents(result.transitions));
    if (result.absorbed) {
      events.push({ type: 'minor-civ:destroyed', data: { minorCivId: fromCivId, conquerorId: pressuringCivId } });
    }
  } else {
    if (!transferCityOwnership) return { state, events: [] };
    next = transferCityOwnership(next, cityId, pressuringCivId, next.turn);
    const pressuringCiv = next.civilizations[pressuringCivId];
    const fromCiv = next.civilizations[fromCivId];
    next = {
      ...next,
      civilizations: {
        ...next.civilizations,
        ...(pressuringCiv ? {
          [pressuringCivId]: {
            ...pressuringCiv,
            diplomacy: modifyRelationship(pressuringCiv.diplomacy, fromCivId, DEFECTION_RELATIONSHIP_PENALTY),
          },
        } : {}),
        // fromCiv may have been eliminated by transferCapturedCityOwnership if this was
        // its last city -- skip the penalty for a civ that no longer exists.
        ...(fromCiv && !fromCiv.isEliminated ? {
          [fromCivId]: {
            ...fromCiv,
            diplomacy: modifyRelationship(fromCiv.diplomacy, pressuringCivId, DEFECTION_RELATIONSHIP_PENALTY),
          },
        } : {}),
      },
    };
  }

  next = clearLoyaltyProgress(next, cityId);
  events.push({ type: 'religion:city-defected', data: { cityId, fromCivId, toCivId: pressuringCivId } });
  return { state: next, events };
}

function applyAmbientFaithDrift(state: GameState): GameState {
  let next = state;
  for (const mc of Object.values(state.minorCivs)) {
    if (mc.isDestroyed) continue;
    const faith = state.cityFaith?.[mc.cityId];
    if (!faith) continue;
    const religion = state.religions?.[faith.religionId];
    if (!religion) continue;
    const religionOwner = state.civilizations[religion.ownerCivId];
    if (!religionOwner || religionOwner.isEliminated) continue;
    const rawCurrent = mc.diplomacy.relationships[religion.ownerCivId] ?? 0;
    const current = Number.isFinite(rawCurrent) ? rawCurrent : 0;
    if (current >= AMBIENT_FAITH_DRIFT_CAP) continue;
    const updated = Math.min(AMBIENT_FAITH_DRIFT_CAP, current + AMBIENT_FAITH_DRIFT_PER_TURN);
    next = {
      ...next,
      minorCivs: {
        ...next.minorCivs,
        [mc.id]: {
          ...requireIndex(next.minorCivs, mc.id),
          diplomacy: {
            ...requireIndex(next.minorCivs, mc.id).diplomacy,
            relationships: { ...requireIndex(next.minorCivs, mc.id).diplomacy.relationships, [religion.ownerCivId]: updated },
          },
        },
      },
    };
  }
  return next;
}

function loyaltyWarningEvent(
  cityId: string,
  pressuringCivId: string,
  currentPoints: number,
  newPoints: number,
  threshold: number,
  tick: number,
): PendingEvent | null {
  let stage: 'start' | 'midpoint' | 'final' | null = null;
  if (tick > 0 && newPoints < threshold && threshold - newPoints <= tick) stage = 'final';
  else if (currentPoints < threshold / 2 && newPoints >= threshold / 2) stage = 'midpoint';
  else if (currentPoints === 0 && newPoints > 0) stage = 'start';
  if (!stage) return null;
  const turnsRemaining = tick > 0 ? Math.max(1, Math.ceil((threshold - newPoints) / tick)) : -1;
  return { type: 'religion:loyalty-warning', data: { cityId, pressuringCivId, stage, turnsRemaining } };
}

export function processLoyaltyTurn(
  state: GameState,
  transferCityOwnership?: (state: GameState, cityId: string, newOwnerId: string, turn: number) => GameState,
): CommandOutcome<GameState> {
  let next = applyAmbientFaithDrift(state);
  const threshold = getLoyaltyThreshold(next);
  const events: PendingEvent[] = [];

  for (const city of Object.values(state.cities)) {
    const pressure = isLoyaltyTrackEligible(next, city.id);
    const faith = next.cityFaith?.[city.id];

    if (!pressure) {
      if (faith?.loyaltyProgress) next = clearLoyaltyProgress(next, city.id);
      continue;
    }

    const liveCity = requireIndex(next.cities, city.id);
    // Inline review fix: the spec requires ownership transfer to clear the record, not
    // just a change in which civ is pressuring -- otherwise a city conquered by a THIRD
    // civ (unrelated to the loyalty flip) that happens to still border the same faith
    // owner would let the new owner inherit the previous owner's accumulated points.
    const existingProgress = faith?.loyaltyProgress;
    const progressMatches = Boolean(
      existingProgress
      && existingProgress.toCivId === pressure.pressuringCivId
      && existingProgress.sinceOwnerId === liveCity.owner,
    );
    const currentPoints = progressMatches && existingProgress && Number.isFinite(existingProgress.points)
      ? Math.max(0, existingProgress.points)
      : 0;

    const tick = getLoyaltyTickAmount(next, liveCity, pressure.religion);
    const newPoints = Math.min(threshold, currentPoints + tick);

    if (tick > 0) {
      next = setLoyaltyPoints(next, city.id, pressure.pressuringCivId, newPoints, liveCity.owner);
      const warning = loyaltyWarningEvent(city.id, pressure.pressuringCivId, currentPoints, newPoints, threshold, tick);
      if (warning) events.push(warning);
    } else if (existingProgress && !progressMatches) {
      next = clearLoyaltyProgress(next, city.id);
    }

    if (newPoints >= threshold) {
      const defected = executeLoyaltyDefection(next, city.id, pressure.pressuringCivId, transferCityOwnership);
      next = defected.state;
      events.push(...defected.events);
    }
  }

  return { state: next, events };
}
