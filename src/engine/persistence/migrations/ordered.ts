import { normalizeVassalage } from '@/engine/persistence/vassalage-normalization';
import { migrateDominationIntel } from './steps/domination-intel';
import { normalizeMinorCivLeagueState } from '@/engine/persistence/minor-civ-league-normalization';
import type { OrderedMigration } from './types';
import { migrateMinorCivFoundedTurn } from './steps/minor-civ-founded-turn';
import { migrateSpiesLeaveForeignCities } from './steps/spies-leave-foreign-cities';
import { migrateShipsOnSailableWater } from './steps/ships-on-sailable-water';
import { migrateToEra13Foundation } from './steps/tech-identity';
import { migrateLateResources } from './steps/late-resources';
import { migrateAutonomyNetwork, migrateAutonomyNetworkPostures } from './steps/autonomy-network';
import { migrateLegacyBasedAircraft } from './steps/legacy-aircraft';
import { migrateDualEraWorldAge } from './steps/world-age';
import { migrateCircularManufacturingChoices } from './steps/circular-manufacturing';
import { migrateCombatNotificationDetails } from './steps/combat-notifications';
import { migrateCoastalHullsOffOcean } from './steps/coastal-hulls';
import { migrateRetimedCavalry, migrateRetimedKnight, migrateRetimedEraNineUnits } from './steps/retimed-units';
import { migrateLegacyMainFixups } from './steps/legacy-main-fixups';
import { normalizeCoastalBatteryCounterfireTurns } from './steps/coastal-battery';
import { migrateBarbarianCampPressure } from './steps/barbarian-pressure';
import {
  migrateCrisisForceContainer,
  migrateCrisisForceRecords,
  migrateStampedeContainer,
  migrateRogueElephantHostContainer,
  migrateRogueElephantHostRecords,
} from './steps/crisis';
import { migrateStrategicStrikeLedger } from './steps/strategic-strikes';
import { migrateLandmassSeamTags } from './steps/landmass-seam-tags';
import {
  normalizeLegendaryWonderMilitaryFacts,
  normalizeLegendaryWonderTacticalEffects,
} from './steps/legendary-wonders';
import { normalizeGeneratedGenerals } from './steps/generated-generals';
import { migrateResearchCostsV24 } from './steps/research-costs';
import { migrateMarsMissionArchitectureCostV30 } from './steps/mars-mission-architecture-cost';
import { repairFederalismFields } from './steps/federalism';
import { repairGovernancePolicyFields } from './steps/governance-policies';
import { repairGovernorAssignmentFields } from './steps/governor-assignments';
import { repairCityBombardmentTallies } from './steps/bombardment';
import { migrateCommercePermissions } from './steps/commerce-permissions';
import { migrateTradeRouteSettlement } from './steps/trade-route-settlement';
import { migrateTradeRoutePersistence } from './steps/trade-route-persistence';
import { migrateMaterialReserves } from './steps/material-reserves';
import { migrateRetiredMarketAccess } from './steps/retired-market-access';
import { migrateCommandSequence } from './steps/command-sequence';
import { migrateRngState } from './steps/rng-state';

/**
 * #1023 — the ordered versioned migrations, one per schema step.
 *
 * ADMISSION CRITERION: the persisted shape changed at schema N, and a save
 * written below N cannot be read correctly without this transformation. Runs
 * exactly once, in ascending order, only for saves below the current version.
 *
 * The registry must be dense from 1 to `CURRENT_SAVE_SCHEMA_VERSION` — a gap is
 * a hard load failure for every older save. `migrateSaveToCurrent` still throws
 * on one at runtime, and `save-migrations.test.ts` ("save migration registry
 * integrity") fails on one at test time, which is where you want to find it.
 *
 * Adding an entry here means bumping `CURRENT_SAVE_SCHEMA_VERSION` in the same
 * change (see `.claude/rules/save-compatibility.md`).
 */
export const ORDERED_MIGRATIONS: readonly OrderedMigration[] = [
  {
    version: 1,
    id: 'era-13-foundation',
    reason: 'Legacy saves had no stable gameId and used technology ids renamed at the era-13 boundary; every deterministic RNG stream keys off gameId.',
    apply: migrateToEra13Foundation,
  },
  {
    version: 2,
    id: 'late-resources',
    reason: 'Late-era resource deposits did not exist when the save was written and must be placed reproducibly from its own gameId.',
    apply: migrateLateResources,
  },
  {
    version: 3,
    id: 'autonomy-network',
    reason: 'The autonomy/network subsystem added required containers plus cyber-unit plans that readers cannot synthesize.',
    apply: migrateAutonomyNetwork,
  },
  {
    version: 4,
    id: 'legacy-based-aircraft',
    reason: 'Aircraft persisted without a valid air base must be re-homed or removed; leaving them strands units the movement system cannot resolve.',
    apply: migrateLegacyBasedAircraft,
  },
  {
    version: 5,
    id: 'dual-era-world-age',
    reason: 'World Age became a derived majority of per-civ personal eras, replacing the single persisted era field.',
    apply: migrateDualEraWorldAge,
  },
  {
    version: 6,
    id: 'autonomy-network-postures',
    reason: 'Posture fields were added to every autonomy civ state after the container itself shipped.',
    apply: migrateAutonomyNetworkPostures,
  },
  {
    version: 7,
    id: 'circular-manufacturing-choices',
    reason: 'Circular Manufacturing choices had to be re-derived against actually-built projects; a stale choice grants a material the empire never earned.',
    apply: migrateCircularManufacturingChoices,
  },
  {
    version: 8,
    id: 'combat-notification-details',
    reason: 'Combat notifications gained structured detail; entries written before it render as half-populated log rows.',
    apply: migrateCombatNotificationDetails,
  },
  {
    version: 9,
    id: 'coastal-hulls-off-ocean',
    reason: '#751 made coastal-only hulls illegal on open ocean; a save with one has a unit no movement rule can legally move.',
    apply: migrateCoastalHullsOffOcean,
  },
  {
    version: 10,
    id: 'retimed-cavalry',
    reason: 'Cavalry moved era; an already-queued one is grandfathered exactly once without making new early Cavalry legal.',
    apply: migrateRetimedCavalry,
  },
  {
    version: 11,
    id: 'retimed-knight',
    reason: 'Knight moved era after the Cuirassier retime; same one-time grandfathering contract as Cavalry.',
    apply: migrateRetimedKnight,
  },
  {
    version: 12,
    id: 'legacy-main-fixups',
    reason: '#787 absorbed eighteen fixups that previously ran only on the hot-seat campaign-entry path, so solo saves never received them.',
    apply: migrateLegacyMainFixups,
  },
  {
    version: 13,
    id: 'coastal-battery-counterfire-turns',
    reason: 'Per-city Coastal Battery counterfire markers were added; a malformed or absent marker corrupts counterfire timing.',
    apply: normalizeCoastalBatteryCounterfireTurns,
  },
  {
    version: 14,
    id: 'barbarian-camp-pressure',
    reason: 'The coarse per-camp pressure ledger was added and is read without a fallback by the threat-pressure system.',
    apply: migrateBarbarianCampPressure,
  },
  {
    version: 15,
    id: 'crisis-force-container',
    reason: 'Crisis forces became persisted world actors; the container must exist before any crisis can be resolved on load.',
    apply: migrateCrisisForceContainer,
  },
  {
    version: 16,
    id: 'crisis-force-records',
    reason: 'The crisis-force record shape changed after the container shipped.',
    apply: migrateCrisisForceRecords,
  },
  {
    version: 17,
    id: 'stampede-container',
    reason: 'Beast Stampede state became persisted and target-scoped.',
    apply: migrateStampedeContainer,
  },
  {
    version: 18,
    id: 'rogue-elephant-host-container',
    reason: 'Rogue Elephant Host state became persisted and target-scoped.',
    apply: migrateRogueElephantHostContainer,
  },
  {
    version: 19,
    id: 'rogue-elephant-host-records',
    reason: 'The host and crisis-force record shapes changed after their containers shipped.',
    apply: migrateRogueElephantHostRecords,
  },
  {
    version: 20,
    id: 'strategic-strike-ledger',
    reason: '#545 MR4 made strategicStrikesReceivedFrom a DiplomacyState field; retaliation classification reads it as an append-only history.',
    apply: migrateStrategicStrikeLedger,
  },
  {
    version: 21,
    id: 'legendary-wonder-military-facts',
    reason: 'Legendary-wonder military facts became persisted quest evidence rather than being recomputed from later state.',
    apply: normalizeLegendaryWonderMilitaryFacts,
  },
  {
    version: 22,
    id: 'legendary-wonder-tactical-effects',
    reason: 'Owner-scoped tactical effect state became persisted; without it a completed wonder silently grants nothing.',
    apply: normalizeLegendaryWonderTacticalEffects,
  },
  {
    version: 23,
    id: 'generated-generals',
    reason: '#888 made the fallback-generated officer registry authoritative for identity; without it a generated General is renamed by a later name-pool edit.',
    apply: normalizeGeneratedGenerals,
  },
  {
    version: 24,
    id: 'research-costs-v24',
    reason: '#917 retuned technology costs; in-flight research must keep its invested percentage rather than its absolute progress.',
    apply: migrateResearchCostsV24,
  },
  {
    version: 25,
    id: 'federalism-fields',
    reason: 'Federal Autonomy added two optional Civilization fields. See the corruption-repair registry: this step is scrub-only and takes a number solely so the repair has a version boundary.',
    apply: repairFederalismFields,
  },
  {
    version: 26,
    id: 'city-bombardment-tallies',
    reason: 'City.bombardment added the per-turn cap tally. Like 25, scrub-only — the number exists to give the repair a version boundary.',
    apply: repairCityBombardmentTallies,
  },
  {
    version: 27,
    id: 'vassalage',
    reason: '#910 made vassalage bilateral; a one-sided or dangling role silently breaks protection obligations and independence checks.',
    apply: normalizeVassalage,
  },
  {
    version: 28,
    id: 'minor-civ-leagues',
    reason: '#496 added the regional-compact container. Additive persistent container only; formation stays a world-turn action.',
    apply: normalizeMinorCivLeagueState,
  },
  {
    version: 29,
    id: 'domination-intel',
    reason: '#985 MR2 persists only earned Domination observations; older saves receive an empty ledger rather than omniscient historical backfill.',
    apply: migrateDominationIntel,
  },
  {
    version: 30,
    id: 'mars-mission-architecture-cost',
    reason: '#986 added a building that requires Mars Robotics Initiative, flipping mars-mission-architecture\'s automatic pacing band and its research-pacing-formula cost from 2150 to 2975; in-flight research on it must keep its invested percentage, same pattern as migration 24.',
    apply: migrateMarsMissionArchitectureCostV30,
  },
  {
    version: 31,
    id: 'governance-policy-fields',
    reason: '#987 added two optional Civilization fields for governance policies. Like 25, scrub-only — the number exists to give the repair a version boundary.',
    apply: repairGovernancePolicyFields,
  },
  {
    version: 32,
    id: 'governor-assignment-fields',
    reason: '#928 added two optional Civilization fields for governor assignments. Like 25/31, scrub-only — the number exists to give the repair a version boundary.',
    apply: repairGovernorAssignmentFields,
  },
  {
    version: 33,
    id: 'commerce-permissions',
    reason: '#1499 MR02 made foreign commerce require commercial permission; a save written before it holds foreign routes nobody granted, so each gets the one-time route-only transition allowance sized to its own committed journey. Recorded here so a reload never refreshes it.',
    apply: migrateCommercePermissions,
  },
  {
    version: 34,
    id: 'trade-route-settlement',
    reason: '#1501 MR04 made route income a settlement paid only for a completed round of validated service; an existing route therefore needs a payable-round budget derived from its own committed journey and a starting progress round, after which the normal per-round rules apply.',
    apply: migrateTradeRouteSettlement,
  },
  {
    version: 35,
    id: 'trade-route-persistence',
    reason: '#1502 MR05 retired the finite trip counter: a route no longer expires, so a save written before it must not keep a dead tripsRemaining value on its units.',
    apply: migrateTradeRoutePersistence,
  },
  {
    version: 36,
    id: 'material-reserves',
    reason: '#1506 MR09 activated hard-material production: a save written before it has no reserve ledger, and its legacy-entitled active work must receive one bounded native seed plus finite imported assistance exactly once. The schema guard is what prevents a reload from granting again.',
    apply: migrateMaterialReserves,
  },
  {
    version: 37,
    id: 'retired-market-access',
    reason: '#1516 MR19 retired the instant access market. A pre-containment save may still carry purchased access entries; schema 36 already funded any active work they entitled, so this step converts a live luxury entry into delivered service coverage at its recorded expiry, drops a strategic entry without fabricating stock, and clears the list so no runtime branch reads it again.',
    apply: migrateRetiredMarketAccess,
  },
  {
    version: 38,
    id: 'minor-civ-founded-turn',
    reason: '#497 records when each city-state came into being so graduation eligibility can read a survival age. A city-state in an older save has no founding record, so it is stamped once with the load turn: it starts ageing from the upgrade rather than being treated as ancient, which keeps a legacy campaign from graduating anyone the moment the system exists.',
    apply: migrateMinorCivFoundedTurn,
  },
  {
    version: 39,
    id: 'spies-leave-foreign-cities',
    reason: 'A spy may no longer stand on a city its owner does not hold: it infiltrates from the adjacent tile, and movement blocks every foreign city, allied ones included, for a spy. An older save can hold a spy parked on a foreign city (idle, or lying low after a failed attempt), which locked the owner out of its own city and stacked with what it trained. Each is moved once to a legal tile next to that city, else home to its capital; one with nowhere legal to go is kept, never deleted.',
    apply: migrateSpiesLeaveForeignCities,
  },
  {
    version: 40,
    id: 'ships-on-sailable-water',
    reason: 'Pirates now follow the same hull rules as every ship (no coast-only hull on open ocean), and the units-on-enterable-terrain invariant checks every ship. Deep-sea flotillas used to be crewed with coast-only galleys and corsairs on open ocean, where they could never sail. Such a flotilla hull is refitted in place as the lightest ocean-going pirate hull; any other ship on terrain it cannot enter moves once to the nearest water it can sail within three (a pirate hull with none is refitted too). Land units are left to their own designed recovery (#447); nothing is deleted.',
    apply: migrateShipsOnSailableWater,
  },
  {
    version: 41,
    id: 'landmass-seam-tags',
    reason: 'Landmass tagging now follows the horizontal seam, so a continent crossing the edge of a wrapping map is one landmass, not two. An older save keeps its split tags (the load path only tags untagged land), which counted a city founded across the seam on the home continent as a foreign-landmass settlement and split threat pressure. The map is re-tagged once; records keyed by an old tag move to its new tag, keeping the later turn where two merge; a flat or already-correct map is unchanged.',
    apply: migrateLandmassSeamTags,
  },
  {
    version: 42,
    id: 'retimed-era-nine-units',
    reason: 'Mechanized Infantry and Mobile AA moved to era 10 technologies; an already-queued one is grandfathered exactly once without making new early ones legal.',
    apply: migrateRetimedEraNineUnits,
  },
  {
    version: 43,
    id: 'command-sequence',
    reason: '#2455 (M1.1) introduces a required monotonic commandSequence counter for same-turn save ordering and mid-turn checkpoints; older saves without it upcast once to 0.',
    apply: migrateCommandSequence,
  },
  {
    version: 44,
    id: 'rng-state',
    reason: '#2456 (M1.2) introduces a versioned rngState contract describing stateless keyed streams and exact checkpoint-resumable stream state; older saves without it upcast once to version 1 with empty resumable streams.',
    apply: migrateRngState,
  },
];

/** Version-keyed view, for the ordered loop and the gap check. */
export const ORDERED_MIGRATIONS_BY_VERSION: Readonly<Record<number, OrderedMigration>> =
  Object.fromEntries(ORDERED_MIGRATIONS.map(migration => [migration.version, migration]));
