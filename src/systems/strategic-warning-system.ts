import { requireIndex } from '@/systems/record-entry';
import type { GameEvents, GameState, HexCoord, ResourceType } from '@/core/types';
import type { AIStrategicPlan, CivPressureLedger } from '@/core/types/ai';
import type { EventBus } from '@/core/event-bus';
import { createEmptyOpponentAIState } from '@/systems/empty-opponent-ai-state';
import { draftOf, type Draft } from '@/core/types/immutability';
import { getVisibility } from '@/systems/fog-of-war';
import { hexKey } from '@/systems/hex-utils';
import { isTrustedObservedLastSeenTile } from '@/systems/last-seen-presentation';
import {
  getCivAvailableResources,
  isResourceTileDeniedByHostileOccupation,
} from '@/systems/resource-acquisition-system';
import { getCivilizationLiveness } from '@/systems/civilization-liveness';
import { buildDominationKnowledge } from '@/systems/domination-knowledge';
import { getDominationThreats } from '@/systems/domination-presentation';
import { resolveBarbarianArchetype, type BarbarianArchetype } from '@/systems/barbarian-archetype';
import { getObservedUnitForViewer, shouldListMajorCivForViewer } from '@/systems/viewer-intel';
import { getTrustedLastSeenSnapshots } from '@/systems/viewer-military-intel';

// #1090: archetype identity is a behavioral pattern the player is meant to learn to
// recognize (matching the issue's own "clues that distinguish raiders, warlords..."
// framing) -- not a secret the camp senses/observes, so no new fog/evidence check is
// needed to name it once a warning is already being raised for this camp under the
// SAME evidence gate every other barbarian warning already uses.
const BARBARIAN_ARCHETYPE_ACTOR_NAME: Record<BarbarianArchetype, string> = {
  raider: 'Raiders',
  predator: 'Predators',
  warlord: 'Warlords',
};

type StrategicWarning = GameEvents['ai:strategic-warning'];

function emptyLedger(): Draft<CivPressureLedger> {
  return {
    activeIndependentThreatIds: [],
    recoveryUntilTurn: 0,
    lastResolvedThreatTurn: null,
    lastWarningTurnByKey: {},
    lastStrategicAudioTurn: null,
  };
}

function isVisible(state: GameState, viewerId: string, coord: HexCoord): boolean {
  const visibility = state.civilizations[viewerId]?.visibility;
  return Boolean(visibility && getVisibility(visibility, coord) === 'visible');
}

function trustedLastSeenAt(state: GameState, viewerId: string, coord: HexCoord) {
  const presentation = state.civilizations[viewerId]?.visibility.lastSeen?.[hexKey(coord)];
  return isTrustedObservedLastSeenTile(presentation) ? presentation : null;
}

function regionLabel(state: GameState, coord: HexCoord): string {
  const horizontal = coord.q < state.map.width / 3
    ? 'western'
    : coord.q > state.map.width * 2 / 3 ? 'eastern' : '';
  const vertical = coord.r < state.map.height / 3
    ? 'northern'
    : coord.r > state.map.height * 2 / 3 ? 'southern' : '';
  return `${vertical || horizontal || 'outer'}${vertical && horizontal ? `-${horizontal}` : ''} marches`;
}

function planEvidence(
  state: GameState,
  viewerId: string,
  plan: AIStrategicPlan,
  ownerId: string,
): { evidence: 'visible' | 'remembered'; coord: HexCoord } | null {
  for (const id of [...plan.assignedUnitIds].sort((a, b) => a.localeCompare(b))) {
    const unit = state.units[id];
    const observed = unit && getObservedUnitForViewer(state, viewerId, unit);
    if (observed?.owner === ownerId) return { evidence: 'visible', coord: { ...observed.position } };
  }

  const remembered = getTrustedLastSeenSnapshots(state, viewerId)
    .map(({ snapshot }) => snapshot)
    .filter(tile => Array.isArray(tile.units) && tile.units.some(unit =>
      unit?.owner === ownerId && plan.assignedUnitIds.includes(unit.id)))
    .sort((left, right) =>
      right.observedTurn - left.observedTurn
      || hexKey(left.coord).localeCompare(hexKey(right.coord)))[0];
  return remembered
    ? { evidence: 'remembered', coord: { ...remembered.coord } }
    : null;
}

function safePlanTarget(
  state: GameState,
  viewerId: string,
  plan: AIStrategicPlan,
): Pick<StrategicWarning, 'targetLabel' | 'target'> {
  if (plan.target.kind !== 'city') return {};
  const city = state.cities[plan.target.id];
  if (
    city
    && (
      city.owner === viewerId
      || isVisible(state, viewerId, city.position)
    )
  ) {
    return {
      targetLabel: city.name,
      target: { kind: 'map', coord: { ...city.position }, label: city.name },
    };
  }
  const remembered = trustedLastSeenAt(state, viewerId, plan.target.lastKnownPosition);
  if (remembered?.city?.id === plan.target.id) {
    return {
      targetLabel: remembered.city.name,
      target: {
        kind: 'map',
        coord: { ...remembered.coord },
        label: remembered.city.name,
      },
    };
  }
  return {};
}

function targetIdentity(warning: Omit<StrategicWarning, 'warningKey' | 'playAudio'>): string {
  if (warning.target) return hexKey(warning.target.coord);
  if (warning.resource) return warning.resource;
  return warning.regionLabel ?? 'regional';
}

function withKey(
  warning: Omit<StrategicWarning, 'warningKey' | 'playAudio'>,
): StrategicWarning {
  return {
    ...warning,
    warningKey: [
      warning.viewerId,
      warning.actorId,
      warning.kind,
      targetIdentity(warning),
    ].join(':'),
    playAudio: false,
  };
}

function samePlanTransition(
  before: AIStrategicPlan | null | undefined,
  after: AIStrategicPlan,
  phase: AIStrategicPlan['phase'],
): boolean {
  return before?.id === after.id && before.phase === phase;
}

/** A plan advancing on, or attacking, a city the viewer owns. */
function isAdvanceOnViewerCity(state: GameState, viewerId: string, plan: AIStrategicPlan): boolean {
  return (plan.phase === 'advancing' || plan.phase === 'attacking')
    && plan.target.kind === 'city'
    && state.cities[plan.target.id]?.owner === viewerId;
}

function wasAdvanceVisible(
  before: GameState,
  viewerId: string,
  beforePlan: AIStrategicPlan | null | undefined,
  plan: AIStrategicPlan,
  actorId: string,
): boolean {
  return Boolean(
    beforePlan
    && beforePlan.target.kind === 'city'
    && plan.target.kind === 'city'
    && beforePlan.target.id === plan.target.id
    && isAdvanceOnViewerCity(before, viewerId, beforePlan)
    && planEvidence(before, viewerId, beforePlan, actorId),
  );
}

function deriveMajorWarnings(
  before: GameState,
  after: GameState,
  viewerId: string,
): StrategicWarning[] {
  const warnings: StrategicWarning[] = [];
  for (const actorId of Object.keys(after.opponentAI?.majorCivs ?? {}).sort()) {
    const actor = after.civilizations[actorId];
    if (!actor || actor.isHuman || !getCivilizationLiveness(after, actorId).living) continue;
    const plan = requireIndex(after.opponentAI!.majorCivs, actorId).primaryPlan;
    if (!plan) continue;
    const beforePlan = before.opponentAI?.majorCivs[actorId]?.primaryPlan;
    const kind = plan.phase === 'mobilizing'
      ? 'mobilizing'
      : plan.phase === 'withdrawing'
        ? 'withdrawing'
        : isAdvanceOnViewerCity(after, viewerId, plan) ? 'advancing' : null;
    if (!kind) continue;
    const sameTransition = samePlanTransition(beforePlan, plan, plan.phase);
    if (sameTransition && kind !== 'advancing') continue;
    const evidence = planEvidence(after, viewerId, plan, actorId);
    if (!evidence || (sameTransition && evidence.evidence !== 'visible')) continue;
    // An advance the viewer could already see last round is old news, even when the AI re-planned it.
    if (kind === 'advancing' && wasAdvanceVisible(before, viewerId, beforePlan, plan, actorId)) continue;
    const target = evidence.evidence === 'visible'
      ? safePlanTarget(after, viewerId, plan)
      : {};
    warnings.push(withKey({
      viewerId,
      actorId,
      actorName: actor.name,
      kind,
      evidence: evidence.evidence,
      regionLabel: regionLabel(after, evidence.coord),
      ...target,
    }));
  }
  return warnings;
}

function derivePirateWarnings(
  before: GameState,
  after: GameState,
  viewerId: string,
): StrategicWarning[] {
  const warnings: StrategicWarning[] = [];
  const beforeIntel = before.pirates?.intelByCiv[viewerId] ?? {};
  const afterIntel = after.pirates?.intelByCiv[viewerId] ?? {};
  for (const factionId of Object.keys(afterIntel).sort()) {
    const intel = requireIndex(afterIntel, factionId);
    const previous = beforeIntel[factionId];
    // besieging (#522) reuses the 'blockade' warning kind rather than a new one -- a
    // siege requires an active blockade, and the existing "review known pirate waters"
    // message stays accurate. Escalating blockading -> besieging still fires (the
    // knownBehavior values differ, so the duplicate-suppression check below doesn't
    // swallow it), giving the player a second heads-up as the threat worsens; the
    // dedicated 'siege' pirate notification (pirate-notifications.ts) remains the
    // primary, precise alert once HP damage actually starts.
    const kind = intel.knownBehavior === 'blockading' || intel.knownBehavior === 'besieging'
      ? 'blockade'
      : intel.knownBehavior === 'raiding' ? 'raid' : null;
    if (!kind || previous?.knownBehavior === intel.knownBehavior) continue;
    const target = intel.lastKnownHeadquarters && intel.level !== 'rumor'
      ? {
          target: {
            kind: 'map' as const,
            coord: { ...intel.lastKnownHeadquarters.position },
            label: 'Last known pirate waters',
          },
        }
      : {};
    warnings.push(withKey({
      viewerId,
      actorId: factionId,
      actorName: 'Pirates',
      kind,
      evidence: 'earned-intel',
      ...target,
    }));
  }
  return warnings;
}

function barbarianPlanEvidence(
  state: GameState,
  viewerId: string,
  campId: string,
  plan: AIStrategicPlan,
): 'visible' | 'remembered' | undefined {
  const camp = state.barbarianCamps[campId];
  return camp && isVisible(state, viewerId, camp.position)
    ? 'visible'
    : planEvidence(state, viewerId, plan, 'barbarian')?.evidence;
}

function isBarbarianPlanAimedAt(state: GameState, plan: AIStrategicPlan, viewerId: string): boolean {
  switch (plan.target.kind) {
    case 'resource': return state.map.tiles[hexKey(plan.target.position)]?.owner === viewerId;
    case 'city': return state.cities[plan.target.id]?.owner === viewerId;
    case 'unit': return state.units[plan.target.id]?.owner === viewerId;
    default: return false;
  }
}

function deriveBarbarianWarnings(
  before: GameState,
  after: GameState,
  viewerId: string,
): StrategicWarning[] {
  const warnings: StrategicWarning[] = [];
  for (const campId of Object.keys(after.opponentAI?.barbarianCamps ?? {}).sort()) {
    const plan = requireIndex(after.opponentAI!.barbarianCamps, campId);
    const previous = before.opponentAI?.barbarianCamps[campId];
    if (plan.objective !== 'raid') continue;
    // An unchanged plan is old news, unless it is aimed at the viewer and the viewer only now sees it (#1693):
    // raiders that set out unseen used never to warn at all.
    if (
      previous?.id === plan.id && previous.phase === plan.phase
      && !(isBarbarianPlanAimedAt(after, plan, viewerId)
        && !barbarianPlanEvidence(before, viewerId, campId, previous)
        && barbarianPlanEvidence(after, viewerId, campId, plan))
    ) continue;
    const coord = plan.target.kind === 'resource'
      ? plan.target.position
      : plan.target.kind === 'city' || plan.target.kind === 'unit'
        ? plan.target.lastKnownPosition
        : null;
    if (!coord) continue;
    const evidence = barbarianPlanEvidence(after, viewerId, campId, plan);
    if (!evidence) continue;
    const targetIsSafe = after.map.tiles[hexKey(coord)]?.owner === viewerId
      || isVisible(after, viewerId, coord)
      || Boolean(trustedLastSeenAt(after, viewerId, coord));
    if (!targetIsSafe) continue;
    const resource = plan.target.kind === 'resource'
      ? plan.target.resource
      : undefined;
    const label = resource ? `${resource} outpost` : 'raider target';
    // #1089/#1090: a Warlord's under-mobilized plan keeps objective:'raid' (see
    // barbarian-system.ts) but phase:'mobilizing' -- reuse the SAME 'mobilizing' kind
    // deriveMajorWarnings already uses for major civs, rather than a bare 'raid' warning
    // firing before the camp has actually committed to anything.
    const kind = plan.phase === 'mobilizing' ? 'mobilizing' : 'raid';
    const archetype = resolveBarbarianArchetype(after, campId);
    warnings.push(withKey({
      viewerId,
      actorId: `barbarian:${campId}`,
      actorName: BARBARIAN_ARCHETYPE_ACTOR_NAME[archetype],
      kind,
      evidence,
      ...(resource ? { resource } : {}),
      targetLabel: label,
      target: { kind: 'map', coord: { ...coord }, label },
    }));
  }
  return warnings;
}

function resourceTiles(state: GameState, viewerId: string, resource: ResourceType) {
  return Object.values(state.map.tiles)
    .filter(tile =>
      tile.owner === viewerId
      && tile.resource === resource
      && tile.improvement !== 'none'
      && tile.improvementTurnsLeft === 0)
    .sort((left, right) => hexKey(left.coord).localeCompare(hexKey(right.coord)));
}

function deriveResourceWarnings(
  before: GameState,
  after: GameState,
  viewerId: string,
): StrategicWarning[] {
  const beforeResources = getCivAvailableResources(before, viewerId);
  const afterResources = getCivAvailableResources(after, viewerId);
  const allResources = [...new Set([...beforeResources, ...afterResources])].sort();
  const warnings: StrategicWarning[] = [];
  for (const resource of allResources) {
    const denied = beforeResources.has(resource) && !afterResources.has(resource);
    const restored = !beforeResources.has(resource) && afterResources.has(resource);
    if (!denied && !restored) continue;
    const tiles = resourceTiles(denied ? after : before, viewerId, resource);
    const tile = tiles.find(candidate => denied
      ? isResourceTileDeniedByHostileOccupation(after, viewerId, candidate.coord)
      : isResourceTileDeniedByHostileOccupation(before, viewerId, candidate.coord)
        && !isResourceTileDeniedByHostileOccupation(after, viewerId, candidate.coord));
    if (!tile) continue;
    const label = `${resource} outpost`;
    warnings.push(withKey({
      viewerId,
      actorId: 'hostile-occupation',
      actorName: 'Hostile raiders',
      kind: denied ? 'resource-denied' : 'resource-restored',
      evidence: 'visible',
      resource,
      regionLabel: `${regionLabel(after, tile.coord).replace(' marches', '')} outpost`,
      targetLabel: label,
      target: { kind: 'map', coord: { ...tile.coord }, label },
    }));
  }
  return warnings;
}

function deriveRecoveryWarning(
  before: GameState,
  after: GameState,
  viewerId: string,
): StrategicWarning[] {
  const previous = before.opponentAI?.pressureByCiv[viewerId];
  const current = after.opponentAI?.pressureByCiv[viewerId];
  if (
    !previous
    || !current
    || current.lastResolvedThreatTurn !== after.turn
    || previous.activeIndependentThreatIds.every(id =>
      current.activeIndependentThreatIds.includes(id))
  ) return [];
  return [withKey({
    viewerId,
    actorId: 'independent-threats',
    actorName: 'Raiders',
    kind: 'recovery',
    evidence: 'earned-intel',
  })];
}

const NOTEWORTHY_POSTURES = new Set(['dominate', 'recover'] as const);
type NoteworthyPosture = 'dominate' | 'recover';

/**
 * #1090: surfaces #1086's national intent only for the two "noteworthy" transitions
 * (dominate/recover) -- expand/develop fluctuate too often to be worth a warning and
 * would be spam, mirroring this file's own existing restraint for domination (fires only
 * on a state *change*, never every round). Gated by shouldListMajorCivForViewer, the
 * SAME contact-evidence bar every viewer-safe surface in this codebase already uses --
 * an unmet civ's posture never reaches derivation, let alone presentation.
 */
function derivePostureWarnings(
  before: GameState,
  after: GameState,
  viewerId: string,
): StrategicWarning[] {
  const warnings: StrategicWarning[] = [];
  for (const actorId of Object.keys(after.opponentAI?.nationalIntentByCiv ?? {}).sort()) {
    const actor = after.civilizations[actorId];
    if (!actor || actor.isHuman || !getCivilizationLiveness(after, actorId).living) continue;
    if (!shouldListMajorCivForViewer(after, viewerId, actorId)) continue;
    const current = requireIndex(after.opponentAI!.nationalIntentByCiv, actorId).current;
    if (!NOTEWORTHY_POSTURES.has(current as NoteworthyPosture)) continue;
    const previousIntent = before.opponentAI?.nationalIntentByCiv[actorId]?.current;
    // #1693: an unchanged posture is old news only if the viewer could already see this civ. One that turned to
    // `dominate` before contact used never to be announced at all.
    if (previousIntent === current && shouldListMajorCivForViewer(before, viewerId, actorId)) continue;
    warnings.push(withKey({
      viewerId,
      actorId,
      actorName: actor.name,
      kind: 'posture-shift',
      posture: current as NoteworthyPosture,
      evidence: 'earned-intel',
    }));
  }
  return warnings;
}

function dominationWarning(
  viewerId: string,
  actorId: string,
  kind: Extract<StrategicWarning['kind'], 'domination' | 'domination-eased'>,
): StrategicWarning {
  return {
    viewerId,
    actorId,
    actorName: 'A rival empire',
    warningKey: `${viewerId}:${actorId}:domination`,
    kind,
    evidence: 'earned-intel',
    playAudio: false,
  };
}

function deriveDominationWarnings(
  before: GameState,
  after: GameState,
  viewerId: string,
): StrategicWarning[] {
  const beforeThreatIds = new Set(getDominationThreats(buildDominationKnowledge(before, viewerId))
    .map(threat => threat.contenderId));
  const afterThreatIds = new Set(getDominationThreats(buildDominationKnowledge(after, viewerId))
    .map(threat => threat.contenderId));
  const rising = [...afterThreatIds]
    .filter(actorId => !beforeThreatIds.has(actorId))
    .sort()
    .map(actorId => dominationWarning(viewerId, actorId, 'domination'));
  const eased = [...beforeThreatIds]
    .filter(actorId => !afterThreatIds.has(actorId))
    .sort()
    .map(actorId => dominationWarning(viewerId, actorId, 'domination-eased'));
  return [...rising, ...eased];
}

export function deriveStrategicWarningTransitions(
  beforeRound: Readonly<GameState>,
  finalState: GameState,
  viewerId: string,
): StrategicWarning[] {
  const viewer = finalState.civilizations[viewerId];
  if (!viewer?.isHuman || !getCivilizationLiveness(finalState, viewerId).living) return [];
  const ledger = finalState.opponentAI?.pressureByCiv[viewerId] ?? emptyLedger();
  const warnings = [
    ...deriveMajorWarnings(beforeRound as GameState, finalState, viewerId),
    ...derivePirateWarnings(beforeRound as GameState, finalState, viewerId),
    ...deriveBarbarianWarnings(beforeRound as GameState, finalState, viewerId),
    ...deriveResourceWarnings(beforeRound as GameState, finalState, viewerId),
    ...deriveRecoveryWarning(beforeRound as GameState, finalState, viewerId),
    ...deriveDominationWarnings(beforeRound as GameState, finalState, viewerId),
    ...derivePostureWarnings(beforeRound as GameState, finalState, viewerId),
  ]
    .filter(warning => {
      if (warning.kind === 'domination-eased') return true;
      const lastWarningTurn = ledger.lastWarningTurnByKey[warning.warningKey];
      if (warning.kind === 'domination') {
        return lastWarningTurn === undefined || finalState.turn - lastWarningTurn >= 5;
      }
      return lastWarningTurn !== finalState.turn;
    })
    .sort((left, right) =>
      left.actorId.localeCompare(right.actorId)
      || left.kind.localeCompare(right.kind)
      || left.warningKey.localeCompare(right.warningKey));
  let audioAssigned = ledger.lastStrategicAudioTurn === finalState.turn;
  return warnings.map(warning => {
    const playAudio = warning.kind !== 'domination-eased' && !audioAssigned;
    if (playAudio) audioAssigned = true;
    return { ...warning, playAudio };
  });
}

export function applyStrategicWarningTransitions(
  beforeRound: Readonly<GameState>,
  finalState: GameState,
  bus: EventBus,
): GameState {
  const opponentAI = draftOf(
    finalState.opponentAI ?? createEmptyOpponentAIState(),
  );
  const warnings: StrategicWarning[] = [];
  for (const viewerId of Object.values(finalState.civilizations)
    .filter(civ => civ.isHuman && getCivilizationLiveness(finalState, civ.id).living)
    .map(civ => civ.id)
    .sort()) {
    const viewerWarnings = deriveStrategicWarningTransitions(
      beforeRound,
      finalState,
      viewerId,
    );
    if (viewerWarnings.length === 0) continue;
    const ledger = opponentAI.pressureByCiv[viewerId] ?? emptyLedger();
    opponentAI.pressureByCiv[viewerId] = {
      ...ledger,
      lastWarningTurnByKey: {
        ...ledger.lastWarningTurnByKey,
        ...Object.fromEntries(viewerWarnings
          .filter(warning => warning.kind !== 'domination-eased')
          .map(warning => [
          warning.warningKey,
          finalState.turn,
          ])),
      },
    };
    warnings.push(...viewerWarnings);
  }
  const nextState = { ...finalState, opponentAI };
  for (const warning of warnings) bus.emit('ai:strategic-warning', warning);
  return nextState;
}
