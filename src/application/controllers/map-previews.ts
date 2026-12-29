import { requireIndex } from '@/kernel/record-entry';
/**
 * Tap previews (#1243), split out of `map-interaction-controller.ts`: enemy unit
 * info, the unit-vs-unit forecast card (#1219 attack contract), the city
 * assault/bombard preview (#966 single resolver) and the barbarian camp assault
 * card. Bodies are moved verbatim.
 */
import type { HexCoord } from '@/kernel/hex';
import { hexKey } from '@/kernel/hex-utils';
import { UNIT_DEFINITIONS, UNIT_DESCRIPTIONS } from '@/domain/roster';
import { classifyOwner, isAlwaysHostilePair } from '@/kernel/owner-kind';
import { visibleHostileUnitEntriesAtKey, visibleUnitEntriesAtKey } from '@/application/map-intents/hex-defender-selection';
import { getMinorCivPresentationForPlayer } from '@/systems/minor-civ-presentation';
import { getAmphibiousAssaultMultiplier } from '@/systems/combat-context';
import { buildBattleForecastView } from '@/application/view-models/battle-forecast-projection';
import type { BattleForecastCardInput, EnemyUnitInfoView } from '@/application/panel-views-port';
import { getBeastDefinitionByUnitType } from '@/systems/beast-definitions';
import { canUnitAttackTarget } from '@/systems/attack-targeting';
import { getEmbarkedAssaultTarget } from '@/systems/attack-targeting';

import { resolveCityInteraction } from '@/systems/city-interaction';
import type { MapInteractionControllerDeps } from './map-interaction-shared';
import { describeForeignOwner } from './map-interaction-shared';

export function showEnemyUnitInfo(deps: MapInteractionControllerDeps, intent: { readonly unitId: string }, key: string): void {
  const { session, selectionController } = deps;
    const enemyUnit = visibleUnitEntriesAtKey(session.getState(), key).find(([id]) => id === intent.unitId)?.[1];
    if (!enemyUnit) return;
    const def = UNIT_DEFINITIONS[enemyUnit.type];
    const desc = UNIT_DESCRIPTIONS[enemyUnit.type];
    const ownerKind = classifyOwner(enemyUnit.owner);
    const isMinorCiv = ownerKind === 'minor';
    let ownerName: string;
    let ownerColor: string;

    if (ownerKind === 'barbarian') {
      ownerName = 'Barbarian';
      ownerColor = '#8b4513';
    } else if (ownerKind === 'pirate') {
      ownerName = 'Pirates';
      ownerColor = '#7f1d1d';
    } else if (ownerKind === 'rebel') {
      ownerName = 'Rebels';
      ownerColor = '#6b3f2a';
    } else if (ownerKind === 'beast') {
      ownerName = 'Legendary Beasts';
      ownerColor = '#7a1f2b';
    } else if (isMinorCiv) {
      const presentation = getMinorCivPresentationForPlayer(session.getState(), session.getState().currentPlayer, enemyUnit.owner, 'City-State');
      ownerName = presentation.name;
      ownerColor = presentation.color;
    } else {
      const civ = session.getState().civilizations[enemyUnit.owner];
      ownerName = civ?.name ?? enemyUnit.owner;
      ownerColor = civ?.color ?? '#888';
    }

    const state = session.getState();
    const alwaysHostile = isAlwaysHostilePair(state.currentPlayer, enemyUnit.owner);
    const atWar = (ownerKind === 'major' && (
      deps.currentCiv().diplomacy.atWarWith.includes(enemyUnit.owner)
      || state.civilizations[enemyUnit.owner]?.diplomacy.atWarWith.includes(state.currentPlayer) === true
    )) || (isMinorCiv && (
      deps.currentCiv().diplomacy.atWarWith.includes(enemyUnit.owner)
      || state.minorCivs[enemyUnit.owner]?.diplomacy.atWarWith.includes(state.currentPlayer) === true
    ));
    const relationship: EnemyUnitInfoView['relationship'] = alwaysHostile ? 'Hostile' : atWar ? 'At War' : 'Neutral';

    const panel = deps.getElementById('info-panel');
    if (panel) {
      const hostileStackSize = visibleHostileUnitEntriesAtKey(session.getState(), key).length;
      deps.panelViews.mapPreviews.enemyUnitInfo(panel, {
        ownerName,
        ownerColor,
        relationship,
        unitName: def.name,
        health: enemyUnit.health,
        strength: def.strength,
        description: ownerKind === 'rebel'
          ? `${desc} In revolt: rebels burn improvements and attack units caught alone. Destroy them to restore order.`
          : desc,
        pirateFactionId: ownerKind === 'pirate' ? enemyUnit.owner : undefined,
        stackNote: hostileStackSize > 1 ? `${def.name} defends this stack. ${hostileStackSize} enemy units present.` : undefined,
      }, {
        onClose: selectionController.deselectUnit,
        onOpenPirateWaters: factionId => deps.openPirateWaters({ factionId }),
      });
    }
    return;
}

export function showCombatPreview(deps: MapInteractionControllerDeps, intent: { readonly attackerId: string; readonly defenderId: string }, key: string, coord: HexCoord): void {
  const { session, selection, selectionController } = deps;
    const unit = session.getState().units[intent.attackerId];
    const defender = visibleUnitEntriesAtKey(session.getState(), key).find(([id]) => id === intent.defenderId)?.[1];
    if (!unit || !defender) return;
    const amphibiousAssault = Boolean(unit.transportId);
    const previewAttacker = amphibiousAssault
      ? { ...unit, position: { ...requireIndex(session.getState().units, unit.transportId!).position }, transportId: undefined }
      : unit;
    const defDef = UNIT_DEFINITIONS[defender.type];

    const ownerName = describeForeignOwner(deps, defender.owner);

    const viewerId = session.getState().currentPlayer;
    const view = buildBattleForecastView({
      state: session.getState(),
      viewerId,
      attacker: previewAttacker,
      defender,
      ownerName,
      options: { amphibiousAssault },
    });

    const panel = deps.getElementById('info-panel');
    if (panel) {
      panel.style.display = 'block';
      const notes: BattleForecastCardInput['notes'] = [];
      const defenderBeastDef = getBeastDefinitionByUnitType(defender.type);
      if (defenderBeastDef?.regenPerTurn) {
        notes.push({ text: `⚠ Regenerates ${defenderBeastDef.regenPerTurn} HP every turn`, emphasis: 'warning' });
      }
      if (defenderBeastDef?.navalOnly) {
        notes.push({ text: '⚠ Only ships and ranged units can fight it', emphasis: 'warning' });
      }
      const hostileStackSize = visibleHostileUnitEntriesAtKey(session.getState(), key).length;
      if (hostileStackSize > 1) {
        notes.push({ text: `${defDef.name} defends this stack. ${hostileStackSize} enemy units present.`, emphasis: 'info' });
      }
      const openedState = session.getState();
      const isSameTurnContext = (): boolean => {
        const live = session.getState();
        return live.currentPlayer === openedState.currentPlayer
          && live.turn === openedState.turn
          && live.playthroughId === openedState.playthroughId;
      };
      let previewState: 'active' | 'resolved' = 'active';
      deps.panelViews.mapPreviews.battleForecast(panel, { view, notes }, {
        onCancel: () => {
          if (previewState !== 'active') return;
          previewState = 'resolved';
          if (!isSameTurnContext()) return;
          selectionController.deselectUnit();
        },
        onAttack: () => {
          if (previewState !== 'active') return;
          previewState = 'resolved';
          if (!isSameTurnContext()) return;
          // Read live: the player may have changed selection between the
          // preview rendering and this confirmation.
          const attackerId = selection.getSelectedUnitId();
          const attacker = attackerId ? session.getState().units[attackerId] : undefined;
          const legality = attacker?.transportId
            ? getEmbarkedAssaultTarget(session.getState(), attacker.id, coord, { viewerId: session.getState().currentPlayer })
            : canUnitAttackTarget(session.getState(), attacker, coord, { viewerId: session.getState().currentPlayer });
          if (!legality.ok || legality.targetType !== 'unit') {
            deps.showNotification('That target is no longer attackable.', 'warning');
            if (attackerId) selectionController.selectUnit(attackerId);
            return;
          }
          deps.executeAttack(attackerId!, key);
        },
      });
    }
    return; // Wait for button press
}

export function showAssaultPreview(deps: MapInteractionControllerDeps, intent: { readonly attackerId: string; readonly cityId: string; readonly embarkedAssault?: boolean }): void {
  const { session, selection, selectionController } = deps;
    const attackerUnit = session.getState().units[intent.attackerId];
    const targetCity = session.getState().cities[intent.cityId];
    if (!attackerUnit || !targetCity) return;

    const attackerMultiplier = intent.embarkedAssault
      ? getAmphibiousAssaultMultiplier(session.getState(), attackerUnit, targetCity.position)
      : undefined;
    const effectiveAttacker = intent.embarkedAssault && attackerUnit.transportId
      ? { ...attackerUnit, position: { ...requireIndex(session.getState().units, attackerUnit.transportId).position }, transportId: undefined }
      : attackerUnit;

    // #966: the preview's numbers, labels and denial copy all come from the single
    // city-action resolver, so what the player is shown can never drift from what the
    // executor will accept.
    const interaction = resolveCityInteraction(
      session.getState(),
      effectiveAttacker,
      targetCity,
      { attackerMultiplier },
    );
    // Single source for the attacker's own strength too -- the resolver already ran
    // calculateCityAssaultStrengths, so recomputing it here would be a second source
    // that could drift from the odds shown beside it.
    const captureAction = interaction.available.find(
      (action): action is Extract<typeof action, { kind: 'capture' }> => action.kind === 'capture',
    );

    const panel = deps.getElementById('info-panel');
    if (panel) {
      panel.style.display = 'block';
      const openedState = session.getState();
      const isSameTurnContext = (): boolean => {
        const live = session.getState();
        return live.currentPlayer === openedState.currentPlayer
          && live.turn === openedState.turn
          && live.playthroughId === openedState.playthroughId;
      };
      let previewState: 'active' | 'resolved' = 'active';
      const resolveWithSelectedUnit = (action: (selectedId: string) => void): void => {
        if (previewState !== 'active') return;
        if (!isSameTurnContext()) {
          previewState = 'resolved';
          return;
        }
        const selectedId = selection.getSelectedUnitId();
        if (!selectedId) return;
        previewState = 'resolved';
        action(selectedId);
      };
      deps.panelViews.mapPreviews.cityAction(panel, {
        attackerName: UNIT_DEFINITIONS[attackerUnit.type].name,
        attackerStrength: captureAction?.attackerStrength ?? 0,
        cityName: targetCity.name,
        cityHp: targetCity.hp ?? 100,
        interaction,
        infoText: intent.embarkedAssault
          ? 'Landing -50%. Marine training and adjacent shore bombardment are included.'
          : 'A walled city fights back if it has no garrison.',
      }, {
        onCancel: () => {
          if (previewState !== 'active') return;
          previewState = 'resolved';
          if (!isSameTurnContext()) return;
          selectionController.deselectUnit();
        },
        onBombard: () => {
          resolveWithSelectedUnit(selectedId => deps.bombardCity(selectedId, intent.cityId));
        },
        onHoldSiege: () => {
          resolveWithSelectedUnit(selectedId => deps.holdSiege(selectedId, intent.cityId));
        },
        onAttackDefender: () => {
          resolveWithSelectedUnit(selectedId => deps.executeAttack(selectedId, hexKey(targetCity.position)));
        },
        onCapture: () => {
          resolveWithSelectedUnit(selectedId => {
            const assaultStatus = deps.beginPlayerCityAssault(selectedId, intent.cityId, undefined, undefined, intent.embarkedAssault);
            deps.audio.playCue('combat');
            if (assaultStatus === 'resolved') {
              selectionController.scheduleSelectNextUnit();
            }
          });
        },
      });
    }
    return;
}

export function showCampAssaultPreview(deps: MapInteractionControllerDeps, intent: { readonly attackerId: string; readonly campId: string }): void {
  const { session, selection, selectionController } = deps;
    const attackerUnit = session.getState().units[intent.attackerId];
    const camp = session.getState().barbarianCamps[intent.campId];
    if (!attackerUnit || !camp) return;

    const panel = deps.getElementById('info-panel');
    if (panel) {
      panel.style.display = 'block';
      const previewDiv = document.createElement('div');
      previewDiv.style.cssText = 'background:rgba(100,0,0,0.9);border-radius:12px;padding:12px 16px;';

      const title = document.createElement('div');
      title.style.cssText = 'font-size:13px;color:#e8c170;margin-bottom:6px;';
      title.textContent = camp.banditLordName ? `Assault ${camp.banditLordName}'s Camp` : 'Assault Barbarian Camp';
      previewDiv.appendChild(title);

      const info = document.createElement('div');
      info.style.cssText = 'font-size:11px;opacity:0.8;margin-bottom:8px;';
      info.textContent = `${UNIT_DEFINITIONS[attackerUnit.type].name} destroys the camp for +${15 + camp.strength * 2} gold. No garrison to fight.`;
      previewDiv.appendChild(info);

      const btnRow = document.createElement('div');
      btnRow.style.cssText = 'display:flex;gap:8px;';
      const attackBtn = document.createElement('button');
      attackBtn.id = 'btn-assault-camp-confirm';
      attackBtn.textContent = 'Attack';
      attackBtn.style.cssText = 'flex:1;padding:8px;border-radius:8px;background:#d94a4a;border:none;color:white;font-weight:bold;cursor:pointer;';
      const cancelBtn = document.createElement('button');
      cancelBtn.id = 'btn-cancel-assault-camp';
      cancelBtn.textContent = 'Cancel';
      cancelBtn.style.cssText = 'flex:1;padding:8px;border-radius:8px;background:rgba(255,255,255,0.15);border:none;color:white;cursor:pointer;';
      btnRow.appendChild(attackBtn);
      btnRow.appendChild(cancelBtn);
      previewDiv.appendChild(btnRow);

      panel.innerHTML = '';
      panel.appendChild(previewDiv);

      const openedState = session.getState();
      const isSameTurnContext = (): boolean => {
        const live = session.getState();
        return live.currentPlayer === openedState.currentPlayer
          && live.turn === openedState.turn
          && live.playthroughId === openedState.playthroughId;
      };
      let previewState: 'active' | 'resolved' = 'active';
      cancelBtn.addEventListener('click', () => {
        if (previewState !== 'active') return;
        previewState = 'resolved';
        if (!isSameTurnContext()) return;
        selectionController.deselectUnit();
      });
      attackBtn.addEventListener('click', () => {
        if (previewState !== 'active') return;
        if (!isSameTurnContext()) {
          previewState = 'resolved';
          return;
        }
        const selectedId = selection.getSelectedUnitId();
        if (!selectedId) return;
        previewState = 'resolved';
        // Read live, as the assault-preview branch above does.
        deps.beginPlayerCampAssault(selectedId, intent.campId);
        selectionController.scheduleSelectNextUnit();
      });
    }
    return;
}
