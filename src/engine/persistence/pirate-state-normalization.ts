import type { GameState } from './save-migrations';
import { scanIdCounters } from '@/kernel/id-counters';
import {
  createEmptyPirateState,
  isPirateMaritimeStage,
  PIRATE_RELOCATION_DIRECTIONS,
  PIRATE_STATE_VERSION,
  type PirateFactionIntel,
  type PirateFactionState,
  type PirateHeadquarters,
  type PirateHistoryEntry,
  type PirateIntentState,
  type PirateRelocationDirection,
  type PirateState,
} from '@/core/pirate-state';
import type { Draft } from '@/kernel/immutability';
import { getPirateStageDefinition, PIRATE_NOTORIETY, PIRATE_PRESSURE } from '@/systems/pirate-definitions';
import { isPirateContractInForce, isPirateSuppressionInForce, isPirateTributeInForce } from '@/systems/pirate-lapse';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { isFiniteCoord, isRecord } from '@/kernel/guards';
import { clamp } from '@/kernel/compare';

function isPirateRelocationDirection(value: unknown): value is PirateRelocationDirection {
  return typeof value === 'string'
    && (PIRATE_RELOCATION_DIRECTIONS as readonly string[]).includes(value);
}

function normalizePirateHeadquarters(value: unknown): Draft<PirateHeadquarters> | null {
  if (!isRecord(value)) return null;
  if (value.kind === 'coastal-enclave') {
    if (!isFiniteCoord(value.position) || !Number.isFinite(value.integrity) || !Number.isFinite(value.maxIntegrity)) return null;
    const maxIntegrity = Math.max(1, Number(value.maxIntegrity));
    return {
      kind: 'coastal-enclave',
      position: { ...(value.position as { q: number; r: number }) },
      integrity: clamp(Number(value.integrity), 0, maxIntegrity),
      maxIntegrity,
    };
  }
  if (value.kind !== 'deep-sea-flotilla' || typeof value.flagshipUnitId !== 'string') return null;
  const relocation = isRecord(value.relocation) ? value.relocation : {};
  const planned = isRecord(relocation.planned)
    && Number.isFinite(relocation.planned.plannedRound)
    && Number(relocation.planned.plannedRound) >= 0
    && Number.isFinite(relocation.planned.resolvesOnRound)
    && Number(relocation.planned.resolvesOnRound) === Number(relocation.planned.plannedRound) + 1
    && isPirateRelocationDirection(relocation.planned.direction)
    && Array.isArray(relocation.planned.path)
    && relocation.planned.path.length >= 2
    && relocation.planned.path.length <= 4
    && relocation.planned.path.every(isFiniteCoord)
    ? {
        plannedRound: Number(relocation.planned.plannedRound),
        resolvesOnRound: Number(relocation.planned.resolvesOnRound),
        direction: relocation.planned.direction as NonNullable<Extract<PirateHeadquarters, { kind: 'deep-sea-flotilla' }>['relocation']['planned']>['direction'],
        path: relocation.planned.path.map(coord => ({ ...(coord as { q: number; r: number }) })),
      }
    : null;
  return {
    kind: 'deep-sea-flotilla',
    flagshipUnitId: value.flagshipUnitId,
    relocation: {
      planned,
      lastRelocatedRound: Number.isFinite(relocation.lastRelocatedRound) ? Number(relocation.lastRelocatedRound) : null,
    },
  };
}

function normalizePirateHistory(value: unknown): PirateHistoryEntry[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is PirateHistoryEntry =>
    isRecord(entry)
    && typeof entry.id === 'string'
    && (entry.kind === 'destroyed' || entry.kind === 'contract-resolved')
    && typeof entry.factionId === 'string'
    && /^pirate-\d+$/.test(entry.factionId)
    && typeof entry.factionName === 'string'
    && Number.isFinite(entry.round),
  ).map(entry => structuredClone(entry));
}

function normalizeWarningMarkers(value: unknown, state: GameState): Record<string, boolean> {
  const result: Record<string, boolean> = {};
  if (Array.isArray(value)) {
    for (const civId of value) {
      if (typeof civId === 'string' && state.civilizations[civId]) result[civId] = true;
    }
    return result;
  }
  if (!isRecord(value)) return result;
  for (const [civId, delivered] of Object.entries(value)) {
    if (delivered === true && state.civilizations[civId]) result[civId] = true;
  }
  return result;
}

function normalizePirateIntel(value: unknown, state: GameState, factions: PirateState['factions']): Draft<PirateState['intelByCiv']> {
  if (!isRecord(value)) return {};
  const intelByCiv: Draft<PirateState['intelByCiv']> = {};
  for (const [civId, rawIntelByFaction] of Object.entries(value)) {
    if (!state.civilizations[civId] || !isRecord(rawIntelByFaction)) continue;
    const normalizedByFaction: Record<string, Draft<PirateFactionIntel>> = {};
    for (const [factionId, rawIntel] of Object.entries(rawIntelByFaction)) {
      if (!factions[factionId] || !isRecord(rawIntel) || rawIntel.factionId !== factionId) continue;
      if (rawIntel.level !== 'rumor' && rawIntel.level !== 'sighted' && rawIntel.level !== 'tracked') continue;
      if (!Number.isFinite(rawIntel.discoveredRound) || !Number.isFinite(rawIntel.lastUpdatedRound)) continue;
      const region = isRecord(rawIntel.approximateRegion)
        && isFiniteCoord(rawIntel.approximateRegion.center)
        && Number.isFinite(rawIntel.approximateRegion.radius)
        && Number(rawIntel.approximateRegion.radius) > 0
        ? {
            center: { ...(rawIntel.approximateRegion.center as { q: number; r: number }) },
            radius: Number(rawIntel.approximateRegion.radius),
          }
        : undefined;
      const headquarters = isRecord(rawIntel.lastKnownHeadquarters)
        && (rawIntel.lastKnownHeadquarters.kind === 'coastal-enclave' || rawIntel.lastKnownHeadquarters.kind === 'deep-sea-flotilla')
        && isFiniteCoord(rawIntel.lastKnownHeadquarters.position)
        && Number.isFinite(rawIntel.lastKnownHeadquarters.observedRound)
        ? {
            kind: rawIntel.lastKnownHeadquarters.kind as 'coastal-enclave' | 'deep-sea-flotilla',
            position: { ...(rawIntel.lastKnownHeadquarters.position as { q: number; r: number }) },
            observedRound: Number(rawIntel.lastKnownHeadquarters.observedRound),
            ...(['healthy', 'worn', 'damaged', 'critical'].includes(String(rawIntel.lastKnownHeadquarters.integrityBand))
              ? { integrityBand: rawIntel.lastKnownHeadquarters.integrityBand as 'healthy' | 'worn' | 'damaged' | 'critical' }
              : {}),
          }
        : undefined;
      const hasObservedUnitIds = Array.isArray(rawIntel.observedUnitIds);
      const observedUnitIds = hasObservedUnitIds
        ? (rawIntel.observedUnitIds as unknown[]).filter((id): id is string => typeof id === 'string')
        : [];
      // #1099: a 'sighted'/'tracked' entry legitimately has no lastKnownHeadquarters
      // when the civ has only ever observed this faction's ships, never its
      // headquarters directly (refreshPirateIntel in pirate-presentation.ts creates
      // exactly this shape whenever `hasCurrentObservation` is satisfied by
      // `visibleShipIds` alone). Requiring headquarters unconditionally here silently
      // dropped every such entry on load -- invisible on save/reload once (nothing
      // re-derives it from this state), but the drop meant a second save/reload wiped
      // an intel entry a continuous run still had.
      if (rawIntel.level === 'rumor' ? !region : (!headquarters && observedUnitIds.length === 0)) continue;
      const knownBehavior = rawIntel.knownBehavior === 'patrolling'
        || rawIntel.knownBehavior === 'raiding'
        || rawIntel.knownBehavior === 'blockading'
        || rawIntel.knownBehavior === 'besieging'
        ? rawIntel.knownBehavior
        : undefined;
      const parsedKnownStage = Number(rawIntel.knownMaritimeStage);
      const knownMaritimeStage = isPirateMaritimeStage(parsedKnownStage)
        ? parsedKnownStage
        : undefined;
      normalizedByFaction[factionId] = {
        factionId: factionId as PirateFactionIntel['factionId'],
        level: rawIntel.level,
        discoveredRound: Number(rawIntel.discoveredRound),
        lastUpdatedRound: Number(rawIntel.lastUpdatedRound),
        ...(region ? { approximateRegion: region } : {}),
        ...(headquarters ? { lastKnownHeadquarters: headquarters } : {}),
        ...(knownBehavior ? { knownBehavior } : {}),
        ...(knownMaritimeStage ? { knownMaritimeStage } : {}),
        ...(hasObservedUnitIds ? { observedUnitIds } : {}),
        ...(rawIntel.level === 'tracked'
          && isPirateRelocationDirection(rawIntel.plannedRelocationDirection)
          ? { plannedRelocationDirection: rawIntel.plannedRelocationDirection }
          : {}),
      };
    }
    intelByCiv[civId] = normalizedByFaction;
  }
  return intelByCiv;
}

function normalizePirateIntent(
  value: unknown,
  state: GameState,
  faction: PirateFactionState,
): PirateIntentState | null {
  if (!isRecord(value)) return null;
  if (value.kind !== 'patrol' && value.kind !== 'raid' && value.kind !== 'blockade') return null;
  if (!Number.isFinite(value.plannedRound)) return null;
  const targetCivId = typeof value.targetCivId === 'string' && state.civilizations[value.targetCivId]
    ? value.targetCivId
    : undefined;
  const targetUnitId = typeof value.targetUnitId === 'string' && state.units[value.targetUnitId]
    ? value.targetUnitId
    : undefined;
  const targetCityId = typeof value.targetCityId === 'string' && state.cities[value.targetCityId]
    ? value.targetCityId
    : undefined;
  if (targetUnitId && targetCityId) return null;
  if (value.kind !== 'patrol' && !targetUnitId && !targetCityId) return null;
  if (targetUnitId && targetCivId && state.units[targetUnitId]?.owner !== targetCivId) return null;
  if (targetCityId && targetCivId && state.cities[targetCityId]?.owner !== targetCivId) return null;
  const leaderUnitId = typeof value.leaderUnitId === 'string'
    && faction.shipIds.includes(value.leaderUnitId)
    && state.units[value.leaderUnitId]
    ? value.leaderUnitId
    : undefined;
  if ((value.mode !== 'engage' && value.mode !== 'withdraw') || !leaderUnitId) return null;
  return {
    kind: value.kind,
    ...(targetCivId ? { targetCivId } : {}),
    ...(targetUnitId ? { targetUnitId } : {}),
    ...(targetCityId ? { targetCityId } : {}),
    plannedRound: Math.max(0, Number(value.plannedRound)),
    ...(Number.isFinite(value.lastProgressRound)
      ? { lastProgressRound: Math.max(0, Number(value.lastProgressRound)) }
      : {}),
    ...(Number.isFinite(value.lastTargetDistance)
      ? { lastTargetDistance: Math.max(0, Number(value.lastTargetDistance)) }
      : {}),
    mode: value.mode,
    leaderUnitId,
  };
}

export function normalizePirateState(state: GameState): Draft<PirateState> {
  const savedPirates: unknown = state.pirates;
  const raw = isRecord(savedPirates) ? savedPirates : {};
  const normalized = createEmptyPirateState();
  normalized.version = PIRATE_STATE_VERSION;
  normalized.history = normalizePirateHistory(raw.history);
  normalized.nextSpawnCheckTurn = Number.isFinite(raw.nextSpawnCheckTurn) ? Math.max(0, Number(raw.nextSpawnCheckTurn)) : 0;
  normalized.activatedTurn = Number.isFinite(raw.activatedTurn) ? Number(raw.activatedTurn) : null;
  normalized.activationWarningDeliveredByCiv = normalizeWarningMarkers(raw.activationWarningDeliveredByCiv, state);
  if (isRecord(raw.pressure)) {
    normalized.pressure.value = Number.isFinite(raw.pressure.value) ? Math.max(0, Number(raw.pressure.value)) : 0;
    normalized.pressure.suppression = Array.isArray(raw.pressure.suppression)
      ? raw.pressure.suppression.filter(entry => isRecord(entry)
        && typeof entry.regionKey === 'string'
        && /^-?\d+,-?\d+$/.test(entry.regionKey)
        && Number.isFinite(entry.amount)
        && Number.isFinite(entry.expiresAfterRound)
        && isPirateSuppressionInForce({ expiresAfterRound: Number(entry.expiresAfterRound) }, state.turn),
      ).map(entry => ({
        regionKey: String(entry.regionKey),
        amount: Math.max(0, Number(entry.amount)),
        expiresAfterRound: Number(entry.expiresAfterRound),
      }))
      : [];
  }

  if (isRecord(raw.factions)) {
    for (const [factionId, rawFaction] of Object.entries(raw.factions)) {
      if (!/^pirate-\d+$/.test(factionId) || !isRecord(rawFaction)) continue;
      const headquarters = normalizePirateHeadquarters(rawFaction.headquarters);
      if (!headquarters || typeof rawFaction.name !== 'string') continue;
      if (rawFaction.behavior !== 'patrolling' && rawFaction.behavior !== 'raiding'
        && rawFaction.behavior !== 'blockading' && rawFaction.behavior !== 'besieging') continue;
      if (!isPirateMaritimeStage(Number(rawFaction.maritimeStage))) continue;
      const transitionGuards = isRecord(rawFaction.transitionGuards) ? rawFaction.transitionGuards : {};
      const reminderRounds: Record<string, number> = {};
      if (isRecord(transitionGuards.lastDemandReminderRoundByCiv)) {
        for (const [civId, round] of Object.entries(transitionGuards.lastDemandReminderRoundByCiv)) {
          if (state.civilizations[civId] && Number.isFinite(round)) reminderRounds[civId] = Math.max(0, Number(round));
        }
      }
      // Blockade streak (#522) -- validated per-city so a save/reload doesn't silently
      // reset an in-progress siege's warning-window progress back to 0.
      const blockadeStreakByCity: Record<string, number> = {};
      if (isRecord(rawFaction.blockadeStreakByCity)) {
        for (const [cityId, streak] of Object.entries(rawFaction.blockadeStreakByCity)) {
          if (state.cities[cityId] && Number.isFinite(streak)) blockadeStreakByCity[cityId] = Math.max(0, Number(streak));
        }
      }
      const faction: Draft<PirateFactionState> = {
        id: factionId as PirateFactionState['id'],
        name: rawFaction.name,
        spawnedRound: Number.isFinite(rawFaction.spawnedRound)
          ? Math.max(0, Number(rawFaction.spawnedRound))
          : normalized.activatedTurn ?? state.turn,
        behavior: rawFaction.behavior,
        maritimeStage: Number(rawFaction.maritimeStage) as PirateFactionState['maritimeStage'],
        notoriety: Number.isFinite(rawFaction.notoriety) ? Math.max(0, Number(rawFaction.notoriety)) : 0,
        shipIds: Array.isArray(rawFaction.shipIds) ? rawFaction.shipIds.filter((id): id is string => typeof id === 'string') : [],
        headquarters,
        tributeByCiv: {},
        demandByCiv: {},
        contract: null,
        intent: null,
        transitionGuards: {
          emittedEventKeys: [...new Set(Array.isArray(transitionGuards.emittedEventKeys)
            ? transitionGuards.emittedEventKeys.filter((key): key is string => typeof key === 'string')
            : [])],
          ...(Object.keys(reminderRounds).length > 0 ? { lastDemandReminderRoundByCiv: reminderRounds } : {}),
          ...(Number.isFinite(transitionGuards.lastBehaviorTransitionRound)
            ? { lastBehaviorTransitionRound: Math.max(0, Number(transitionGuards.lastBehaviorTransitionRound)) }
            : {}),
          ...(Number.isFinite(transitionGuards.lastStageReinforcementRound)
            ? { lastStageReinforcementRound: Math.max(0, Number(transitionGuards.lastStageReinforcementRound)) }
            : {}),
          ...(Number.isFinite(transitionGuards.lastFlagshipAttackedRound)
            ? { lastFlagshipAttackedRound: Math.max(0, Number(transitionGuards.lastFlagshipAttackedRound)) }
            : {}),
          ...(Number.isFinite(transitionGuards.rebuildProgress) && Number(transitionGuards.rebuildProgress) > 0
            ? { rebuildProgress: Math.max(0, Number(transitionGuards.rebuildProgress)) }
            : {}),
          ...(Number.isFinite(transitionGuards.rebuildPausedUntilRound)
            ? { rebuildPausedUntilRound: Math.max(0, Number(transitionGuards.rebuildPausedUntilRound)) }
            : {}),
        },
        ...(isRecord(rawFaction.blockadeStreakByCity) ? { blockadeStreakByCity } : {}),
      };
      if (isRecord(rawFaction.tributeByCiv)) {
        for (const [civId, tribute] of Object.entries(rawFaction.tributeByCiv)) {
          if (!state.civilizations[civId] || !isRecord(tribute)) continue;
          if (!Number.isFinite(tribute.paidRound) || !Number.isFinite(tribute.protectedUntilRound)) continue;
          if (!isPirateTributeInForce({ protectedUntilRound: Number(tribute.protectedUntilRound) }, state.turn)) continue;
          faction.tributeByCiv[civId] = {
            paidRound: Number(tribute.paidRound),
            protectedUntilRound: Number(tribute.protectedUntilRound),
          };
        }
      }
      if (isRecord(rawFaction.demandByCiv)) {
        for (const [civId, demand] of Object.entries(rawFaction.demandByCiv)) {
          if (!state.civilizations[civId] || !isRecord(demand)) continue;
          if (!Number.isFinite(demand.demandedRound) || !Number.isFinite(demand.quotedCost)) continue;
          faction.demandByCiv[civId] = {
            demandedRound: Number(demand.demandedRound),
            lastReminderRound: Number.isFinite(demand.lastReminderRound) ? Number(demand.lastReminderRound) : null,
            quotedCost: Math.max(0, Number(demand.quotedCost)),
          };
        }
      }
      if (isRecord(rawFaction.contract)) {
        const employerId = rawFaction.contract.employerId;
        const targetId = rawFaction.contract.targetId;
        const contractValid = headquarters.kind === 'deep-sea-flotilla'
          && faction.maritimeStage === 5
          && typeof employerId === 'string'
          && typeof targetId === 'string'
          && employerId !== targetId
          && Boolean(state.civilizations[employerId])
          && Boolean(state.civilizations[targetId])
          && Number.isFinite(rawFaction.contract.startedRound)
          && Number.isFinite(rawFaction.contract.expiresAfterRound)
          && isPirateContractInForce({ expiresAfterRound: Number(rawFaction.contract.expiresAfterRound) }, state.turn);
        if (contractValid) {
          faction.contract = {
            employerId,
            targetId,
            startedRound: Number(rawFaction.contract.startedRound),
            expiresAfterRound: Number(rawFaction.contract.expiresAfterRound),
            successfulRaidCount: Number.isFinite(rawFaction.contract.successfulRaidCount)
              ? Math.max(0, Number(rawFaction.contract.successfulRaidCount))
              : 0,
            exposed: rawFaction.contract.exposed === true,
            exposureResolvedRaidKeys: Array.isArray(rawFaction.contract.exposureResolvedRaidKeys)
              ? [...new Set(rawFaction.contract.exposureResolvedRaidKeys.filter((key): key is string => typeof key === 'string'))]
              : [],
          };
        }
      }
      faction.intent = normalizePirateIntent(rawFaction.intent, state, faction);
      if (headquarters.kind === 'deep-sea-flotilla' && !state.units?.[headquarters.flagshipUnitId]) {
        if (!normalized.history.some(entry => entry.kind === 'destroyed' && entry.factionId === faction.id)) {
          normalized.history.push({
            id: `pirate-history-destroyed-${faction.id}`,
            kind: 'destroyed',
            factionId: faction.id,
            factionName: faction.name,
            round: state.turn,
            headquartersKind: headquarters.kind,
            destroyedByOwnerId: null,
            bountyAwarded: 0,
            reason: 'missing-flagship',
          });
        }
        continue;
      }
      normalized.factions[factionId] = faction;
    }
  }
  normalized.intelByCiv = normalizePirateIntel(raw.intelByCiv, state, normalized.factions);
  return normalized;
}

export function migrateLegacyPirateFleets(state: GameState): GameState {
  // A corsair hunt still raises a `pirate`-owned fleet (`createPirateFleetNear`) and names it in
  // `huntEntityId`. That fleet is live state, not a legacy one: converting it on load changed the game
  // a reload continued and left the hunt with no foe.
  const huntFleetIds = new Set(Object.values(state.activeCrises ?? {})
    .filter(crisis => crisis.archetype === 'hunt' && crisis.huntEntityId)
    .map(crisis => crisis.huntEntityId!));
  const entries = isRecord(state.pirateFleets) ? Object.entries(state.pirateFleets) : [];
  const allFleets = entries.flatMap(([id, fleet]) =>
    isRecord(fleet) && fleet.id === id && typeof fleet.unitId === 'string'
      && Object.hasOwn(state.units, fleet.unitId) && state.units[fleet.unitId]?.owner === 'pirate'
      ? [fleet] : []).sort((a, b) => a.id.localeCompare(b.id));
  const huntFleets = allFleets.filter(fleet => huntFleetIds.has(fleet.id));
  const legacyFleets = allFleets.filter(fleet => !huntFleetIds.has(fleet.id));
  const huntUnitIds = new Set(huntFleets.map(fleet => fleet.unitId));
  const legacyUnitIds = new Set(allFleets.map(fleet => fleet.unitId));
  const hasOrphanedLegacyUnits = Object.values(state.units ?? {}).some(
    unit => unit.owner === 'pirate' && !legacyUnitIds.has(unit.id),
  );
  if (
    legacyFleets.length === 0
    && isRecord(state.pirateFleets)
    && allFleets.length === entries.length
    && !hasOrphanedLegacyUnits
    && Object.keys(state.pirateFleetCooldownByCivLandmass ?? {}).length === 0
  ) return state;

  const pirates = normalizePirateState(state);
  const factions = { ...pirates.factions };
  const units = Object.fromEntries(
    Object.entries(state.units ?? {}).filter(([, unit]) => unit.owner !== 'pirate' || huntUnitIds.has(unit.id)),
  );
  const scannedCounters = scanIdCounters({ ...state, pirates });
  let nextFactionNumber = Math.max(
    state.idCounters?.nextPirateFactionId ?? 1,
    scannedCounters.nextPirateFactionId ?? 1,
  );
  const activeNames = new Set(Object.values(factions).map(faction => faction.name));
  let converted = false;

  for (const fleet of legacyFleets) {
    const legacyUnit = state.units[fleet.unitId];
    if (!legacyUnit || legacyUnit.owner !== 'pirate') continue;
    converted = true;
    const era = Number.isFinite(fleet.era) ? fleet.era : state.era;
    const stage = clamp(Math.floor(era || 1), 1, 5) as PirateFactionState['maritimeStage'];
    const definition = getPirateStageDefinition(stage);
    const factionId = `pirate-${nextFactionNumber++}` as PirateFactionState['id'];
    const targetName = state.cities[fleet.targetCityId]?.name ?? 'Open Sea';
    const baseName = `Corsairs of ${targetName}`;
    let name = baseName;
    let suffix = 2;
    while (activeNames.has(name)) name = `${baseName} ${suffix++}`;
    activeNames.add(name);
    units[legacyUnit.id] = {
      ...legacyUnit,
      type: definition.anchorHull,
      owner: factionId,
      movementPointsLeft: Math.min(
        legacyUnit.movementPointsLeft,
        UNIT_DEFINITIONS[definition.anchorHull].movementPoints,
      ),
    };
    factions[factionId] = {
      id: factionId,
      name,
      spawnedRound: state.turn,
      behavior: 'raiding',
      maritimeStage: stage,
      notoriety: PIRATE_NOTORIETY.raiding,
      shipIds: [legacyUnit.id],
      headquarters: {
        kind: 'deep-sea-flotilla',
        flagshipUnitId: legacyUnit.id,
        relocation: { planned: null, lastRelocatedRound: null },
      },
      tributeByCiv: {},
      demandByCiv: {},
      contract: null,
      intent: null,
      transitionGuards: { emittedEventKeys: [] },
    };
  }

  return {
    ...state,
    units,
    pirateFleets: Object.fromEntries(huntFleets.map(fleet => [fleet.id, fleet])),
    pirateFleetCooldownByCivLandmass: {},
    // Dropping dangling hunt records or obsolete cooldowns is housekeeping.
    // Only a live fleet migration introduces a new faction and spawn delay.
    pirates: converted ? {
      ...pirates,
      factions,
      activatedTurn: pirates.activatedTurn ?? state.turn,
      nextSpawnCheckTurn: Math.max(pirates.nextSpawnCheckTurn, state.turn + PIRATE_PRESSURE.checkInterval),
    } : pirates,
  };
}
