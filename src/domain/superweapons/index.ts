export { getStrategicArsenalSummaryPresentation, type StrategicArsenalSummaryPresentation } from './arsenal-summary.view';
export { addWarheadToArsenal, spendStrategicArsenal } from './arsenal.commands';
export {
  computeArmsControlCap,
  getActiveArmsControlCap,
  getArsenalStatus,
  getStrategicArsenal,
  getStrategicArsenalCapacity,
  hasKnownStrategicCapability,
  hasManhattanProject,
} from './arsenal.queries';
export { resolveSuperweaponContentDescription } from './content-descriptions.view';
export {
  getEligibleStrategicLaunchPlatforms,
  getLegalStrategicLaunchTargets,
  getStrategicLaunchLegality,
  isStrategicStrikeRetaliation,
  type StrategicLaunchLegalityFailure,
  type StrategicLaunchPlatform,
} from './launch.queries';
export { isSuperweaponsEnabled, resolveSuperweaponsFlag } from './superweapons-setting.queries';
