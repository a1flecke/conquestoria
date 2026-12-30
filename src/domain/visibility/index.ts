export { decayRememberedConfidence, perceiveLocally } from './actor-perception.queries';
export type {
  BarbarianCampView,
  BeastLairView,
  KnownMap,
  MajorCivPerception,
  MajorCivView,
  MinorCivView,
  PerceivedBy,
  PerceivedCity,
  PerceivedUnit,
  PirateFactionView,
} from './actor-perception.types';
export { getVisibleUnitsForPlayer, projectUnitForPlayer } from './apparent-units.queries';
export {
  getSubmarineRevealState,
  hasPotentiallyConcealableForeignUnit,
  isSubmarineType,
  isUnitConcealedFrom,
} from './concealment.queries';
export { withCivilizationContact, withCivilizationContactsFromVisibility } from './contact.commands';
export { hasDiscoveredCity, hasDiscoveredMinorCiv, hasExploredCoord, hasMetCivilization } from './contact.queries';
export {
  reconstructLastSeenFromMap,
  refreshLastSeenPresentationsForCiv,
  refreshLastSeenPresentationsForUnitMove,
  rememberTilesLearnedSecondHand,
  seeTilesWithOtherEyes,
} from './last-seen.commands';
export { healthBand, isTrustedObservedLastSeenTile } from './last-seen.queries';
export {
  createVisibilityMap,
  updateVisibility,
  updateVisibilityForUnitMove,
  withVisionMoveDiagnostics,
} from './sight.commands';
export { getCivCityVisionBonus } from './sight.queries';
export {
  buildCombatPresentation,
  buildCombatSpyIdentifications,
  buildMovePresentationByViewer,
  getCombatPresentationForViewer,
  getEventVisibleViewerIds,
  type ViewerCombatPresentation,
} from './viewer-events.view';
export {
  canInspectCityForViewer,
  getObservedUnitForViewer,
  getOwnersWithVisibleTerritory,
  hasCurrentVisibleEvidence,
  shouldListMajorCivForViewer,
} from './viewer-intel.queries';
export {
  collectPerceivedCities,
  collectPerceivedUnits,
  getContactedCivIds,
  getOwnUnits,
  getTrustedLastSeenSnapshots,
  HEALTH_BAND_MIDPOINTS,
} from './viewer-military-intel.queries';
export { getVisibility, isVisible } from './visibility-map.queries';
export type { LastSeenHealthBand, LastSeenTilePresentation, VisibilityMap } from './visibility.types';
export {
  applyMassSurveillanceReveal,
  applyReconReveals,
  applySatelliteSurveillance,
  applySharedVision,
  revealMinorCivCities,
} from './vision-grants.commands';
