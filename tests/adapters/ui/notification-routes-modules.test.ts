import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as combatRoutes from '@/application/notification-routes/combat-routes';
import * as crisisRoutes from '@/application/notification-routes/crisis-routes';
import * as diplomacyRoutes from '@/application/notification-routes/diplomacy-routes';
import * as empireRoutes from '@/application/notification-routes/empire-routes';
import * as espionageAudience from '@/application/notification-routes/espionage-notification-audience';
import * as espionageRoutes from '@/application/notification-routes/espionage-routes';
import * as legendaryWonderNotifications from '@/application/notification-routes/legendary-wonder-notifications';
import * as mapRoutes from '@/application/notification-routes/map-routes';
import * as notificationAudience from '@/application/notification-routes/notification-audience';
import * as religionRoutes from '@/application/notification-routes/religion-routes';
import * as strategicWarningPresentation from '@/application/notification-routes/strategic-warning-presentation';
import * as worldRoutes from '@/application/notification-routes/world-routes';

/**
 * #1250: notification-routing.ts (1,221 lines, 62 exports, fan-in 15) was split by notification domain and
 * deleted — there is no compatibility barrel. These pins make each module's exact runtime export list
 * explicit, so a new router is a deliberate edit here. Dependency direction (two leaves below eight
 * independent routers, one audience authority) is pinned by the `notification-*` rules in
 * architecture/module-rules.mjs.
 */
const SURFACE: Array<[name: string, module: object, exports: string[]]> = [
  ['combat-routes', combatRoutes, [
    'routeCombatResolved', 'routeCombatRewardEarned', 'routeCombatSpyIdentified',
  ]],
  ['crisis-routes', crisisRoutes, [
    'routeCrisisAidSent', 'routeCrisisContained', 'routeCrisisEscalated', 'routeCrisisFoeHuntedByAlly',
    'routeCrisisResolved', 'routeCrisisSpread', 'routeCrisisStarted', 'routeEventChainResolved',
    'routeEventChainStarted', 'routeOpportunisticWar', 'routeWorldPressureCrisisResolved',
    'routeWorldPressureCrisisStarted',
  ]],
  ['diplomacy-routes', diplomacyRoutes, [
    'TREATY_DECLINE_REASON_TEXT', 'TREATY_LABELS', 'describeWarReason', 'routeAccessLost',
    'routeFirstContact', 'routeIndependenceRequested', 'routePeaceDeclined', 'routePeaceMade',
    'routePeaceRequested', 'routeProtectionFailed', 'routeProtectionRequested',
    'routeSettlementDeclined', 'routeSettlementProposed', 'routeSettlementSigned',
    'routeTreatyAccepted', 'routeTreatyDeclined', 'routeTreatyProposed',
    'routeTributeAccepted', 'routeTributeDemanded', 'routeTributeEnded', 'routeTributeRefused', 'routeVassalAutoPeace',
    'routeVassalAutoWar', 'routeVassalageEnded', 'routeWarDeclared', 'routeWarGoalExceeded',
    'routeWithdrawalBroken', 'routeWithdrawalDemanded', 'routeWithdrawalFulfilled',
    'routeWithdrawalInvalidated', 'routeWithdrawalPromised', 'routeWithdrawalRefused',
  ]],
  ['empire-routes', empireRoutes, [
    'formatEconomyTreasuryStrainMessage', 'routeDroppedProductionItem', 'routeEconomyTreasuryStrain',
    'routeFactionTransition', 'routeRebelPillage',
  ]],
  ['espionage-routes', espionageRoutes, [
    'ESPIONAGE_NOTIFICATION_ROUTES', 'routeCityFlipped', 'routeCourierIntercepted', 'routeDebriefClean', 'routeDoubleAgentExposed',
    'routeIncidentTraced', 'routeIntelReportAcquired', 'routeOfficialBribed', 'routeOperationLanded', 'routeSabotageReliefDiscovered',
    'routeScandalExposed', 'routeSpyExpelled', 'routeSpyPromoted', 'routeSpyTurned', 'routeWentPublic',
  ]],
  ['espionage-notification-audience', espionageAudience, [
    'ESPIONAGE_NOTIFICATION_EVENT_TYPES', 'findUncoveredEspionageNotifications', 'getEspionageNotificationAudience',
  ]],
  ['legendary-wonder-notifications', legendaryWonderNotifications, ['getLegendaryWonderNotification']],
  ['strategic-warning-presentation', strategicWarningPresentation, ['presentStrategicWarning']],
  ['map-routes', mapRoutes, [
    'getTerritoryTileFlippedMessage', 'routeBarbarianSpawned', 'routeTerritoryTileFlipped',
  ]],
  ['notification-audience', notificationAudience, [
    'getNotificationTargetsForEvent',
  ]],
  ['religion-routes', religionRoutes, [
    'routeCityDefected', 'routeLoyaltyWarning', 'routeReligionCityConverted', 'routeReligionFounded',
  ]],
  ['world-routes', worldRoutes, [
    'routeEraAdvanced', 'routeGrandContestClosed', 'routeGrandContestClosingSoon', 'routeGrandContestOpened', 'routeGrandContestPrizeFaded', 'routeLegacyStageReached', 'routeLegendaryWonder', 'routeMinorCivGraduated', 'routeStrategicWarning', 'routeWorldRaceCompleted',
    'routeWorldRaceEntryMooted', 'routeWorldRaceLaunchBegun', 'routeWorldRaceUnlocked',
  ]],
];

describe('#1250 — the notification routers keep their audited public surface', () => {
  for (const [name, module, exports] of SURFACE) {
    it(`${name} exports exactly its responsibility`, () => {
      expect(Object.keys(module).sort()).toEqual([...exports].sort());
    });
  }

  it('every pre-split value export is accounted for exactly once', () => {
    const values = SURFACE.flatMap(([, , exports]) => exports);
    expect(new Set(values).size, 'no export is owned by two modules').toBe(values.length);
    // 62 pre-split exports, of which 1 is a type (NotificationSink) that has no runtime value: 61; +4 tribute routes (#1334); +1 city-state graduation (#497); +1 hostile-operation notice (#419); +3 spy career/counterintelligence notices (#419 Shadows & Secrets).
    // Plus the air-combat spy identification route, and the world-race entry-mooted notice; +2 debrief outcomes (double agent exposed, debrief clean); +6 border-confrontation notices (#1766); +1 Legacy Victory milestone route (#1125); +3 Grand Contest routes (#1693); +1 prize-fade route (#2045).
    // +5 from the three audience and copy leaves moved here from src/adapters/ui (#2056 B4); +1 rebel pillage notice (#2312).
    expect(values).toHaveLength(93);
  });

  it('the compatibility barrel is gone and must not come back', () => {
    expect(existsSync(resolve(__dirname, '../../../src/adapters/ui/notification-routing.ts'))).toBe(false);
  });
});
