import type { UnitDefinition, UnitType } from '@/core/types';
import type { TrainableUnitEntry } from '@/domain/production/production.types';
import { getUnitRoleDefinition } from '@/domain/roster/unit-roles.catalog';
import { getRequiredTechIds } from '@/domain/production/prerequisites.queries';

/** Every problem in the role and upgrade contracts of the trainable units; an empty list means the catalog is sound. */
export function validateUnitRoleDefinitions(
  trainableUnits: readonly TrainableUnitEntry[],
  unitDefinitions: Record<UnitType, UnitDefinition>,
  reachableTechIds: ReadonlySet<string> = new Set(),
): string[] {
  const errors: string[] = [];
  const trainableTypes = new Set(trainableUnits.map(unit => unit.type));
  const visiting = new Set<UnitType>();
  const visited = new Set<UnitType>();

  for (const unit of trainableUnits) {
    const definition = getUnitRoleDefinition(unit.type);
    if (!definition) {
      errors.push(`${unit.type}: missing role definition`);
      continue;
    }
    if (!definition.roleSummary.trim() || definition.roleSummary.trim().split(/\s+/).length > 18) {
      errors.push(`${unit.type}: role summary must contain 1-18 words`);
    }
    if (!definition.aiRoles.length) errors.push(`${unit.type}: missing AI roles`);
    if (unitDefinitions[unit.type].strength > 0 && !unit.upgradesTo && !definition.terminalReason) {
      errors.push(`${unit.type}: combat unit needs an upgrade target or terminal reason`);
    }
    if (unit.upgradesTo && !trainableTypes.has(unit.upgradesTo)) {
      errors.push(`${unit.type}: upgrade target ${unit.upgradesTo} is not trainable`);
    }
    const target = unit.upgradesTo
      ? trainableUnits.find(candidate => candidate.type === unit.upgradesTo)
      : undefined;
    if (target && reachableTechIds.size > 0) {
      for (const techId of getRequiredTechIds(target)) {
        if (!reachableTechIds.has(techId)) {
          errors.push(`${unit.type}: target ${target.type} needs unreachable technology ${techId}`);
        }
      }
    }
    if (unit.upgradesTo
      && (unitDefinitions[unit.type].domain ?? 'land') !== (unitDefinitions[unit.upgradesTo].domain ?? 'land')
      && !definition.domainTransitionReason) {
      errors.push(`${unit.type}: cross-domain upgrade needs a documented transition`);
    }
  }

  const visit = (type: UnitType): void => {
    if (visiting.has(type)) {
      errors.push(`${type}: upgrade cycle detected`);
      return;
    }
    if (visited.has(type)) return;
    visited.add(type);
    const unit = trainableUnits.find(candidate => candidate.type === type);
    if (!unit?.upgradesTo || !trainableTypes.has(unit.upgradesTo)) return;
    visiting.add(type);
    visit(unit.upgradesTo);
    visiting.delete(type);
  };
  for (const unit of trainableUnits) visit(unit.type);
  return errors;
}
