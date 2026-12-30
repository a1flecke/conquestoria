/**
 * Espionage commands: disguise, infiltrate, embed (#1222; unit removal via removeUnits) (#1243), split out of `selection-unit-commands.ts`.
 */
import type { UnitType } from '@/core/types/unit-type';
import { getInfiltrationSuccessChance } from '@/systems/espionage-system';
import { getInfiltrationTargetCity } from '@/systems/espionage-infiltration-target';
import { dispatchPlayerEspionageActionCommand } from './command-empire-action-dispatch';
import type { SelectionCommonDeps, SelectionCore, SelectedUnitCommands, SelectionCommandArgs } from './selection-shared';

export function createEspionageCommands(
  deps: SelectionCommonDeps,
  core: SelectionCore,
  _args: SelectionCommandArgs,
): Pick<SelectedUnitCommands, 'onSetDisguise' | 'onInfiltrate' | 'onEmbed'> {
  const { session } = deps;

  return {
    onSetDisguise: (uid, disguise) => {
      const result = dispatchPlayerEspionageActionCommand(deps, {
        action: { kind: 'set-disguise', spyId: uid, disguise },
      });
      if (!result.ok) return;
      core.selectUnit(uid);
      deps.showNotification(disguise ? `Spy disguised as ${disguise}.` : 'Disguise removed.', 'info');
    },
    onInfiltrate: (uid) => {
      const live = session.getState();
      const unit = live.units[uid];
      if (!unit || unit.owner !== live.currentPlayer) return;
      const civEsp = live.espionage?.[live.currentPlayer];
      if (!civEsp) return;
      // Spies infiltrate from the tile next to a rival civilization's city; they never enter it.
      const targetCity = getInfiltrationTargetCity(live, unit);
      if (!targetCity) { deps.showNotification('Move the spy next to a rival civilization\'s city to infiltrate it.', 'info'); return; }

      const alreadyInside = Object.values(civEsp.spies).some(
        s => s.infiltrationCityId === targetCity.id &&
             (s.status === 'stationed' || s.status === 'on_mission'),
      );
      if (alreadyInside) { deps.showNotification('You already have a spy in that city.', 'info'); return; }

      const cityCI = live.espionage[targetCity.owner]?.counterIntelligence[targetCity.id] ?? 0;
      const chance = getInfiltrationSuccessChance(unit.type as UnitType, civEsp.spies[uid]?.experience ?? 0, cityCI);
      const preview = `Infiltrate ${targetCity.name}?\n\nSuccess chance: ${Math.round(chance * 100)}%\nCity CI: ${cityCI}\n\nIf caught, spy may be lost permanently.`;
      if (!window.confirm(preview)) return;

      const result = dispatchPlayerEspionageActionCommand(deps, {
        action: { kind: 'infiltrate', spyId: uid },
      });
      if (!result.ok) return;

      const cityName = result.outcome.cityName ?? targetCity.name;
      if (result.outcome.infiltrated) {
        const scoutedCount = result.outcome.scoutedCount ?? 0;
        const revealed = scoutedCount > 0
          ? ` Scout revealed ${scoutedCount} tile${scoutedCount !== 1 ? 's' : ''} around it.`
          : '';
        deps.showNotification(`Spy successfully infiltrated ${cityName}.${revealed} Open Intel panel to issue orders.`, 'success');
        core.deselectUnit();
      } else if (result.outcome.caught) {
        core.deselectUnit();
      } else {
        const cooldown = result.outcome.cooldownTurns ?? 3;
        deps.showNotification(`Spy failed to infiltrate ${cityName}. Lying low for ${cooldown} turns.`, 'info');
        core.selectUnit(uid);
      }
    },
    onEmbed: (uid) => {
      const result = dispatchPlayerEspionageActionCommand(deps, {
        action: { kind: 'embed', spyId: uid },
      });
      if (!result.ok) return;
      core.deselectUnit();
      deps.showNotification(`Spy embedded in ${result.outcome.cityName ?? 'city'}. Counter-intelligence boosted.`, 'info');
    },
  };
}
