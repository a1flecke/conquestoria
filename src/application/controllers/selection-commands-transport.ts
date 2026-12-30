/**
 * Transport and pirate-assault commands: load / unload, cargo board, pirate headquarters assault (#1243), split out of `selection-unit-commands.ts`.
 * Callbacks are moved verbatim; each reaches selection through the `SelectionCore` handle.
 */
import type { Unit } from '@/core/types';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { getUnitCargoSize, getTransportCargoUsed, getTransportCapacity, canLoadUnitOntoTransport, getTransportCargo, getUnloadDestinations } from '@/systems/transport-system';
import { dispatchPlayerDisembarkCommand, dispatchPlayerEmbarkCommand } from './command-move-dispatch';
import { findAvailablePirateHeadquartersAssault } from '@/application/map-intents/pirate-headquarters-assault';
import { getPirateWatersPresentation } from '@/systems/pirate-presentation';
import type { SelectionCommonDeps, SelectionCore, SelectedUnitCommands, SelectionCommandArgs } from './selection-shared';

export function executeBoardTransport(
  deps: SelectionCommonDeps,
  core: SelectionCore,
  uid: string,
  transportId: string,
): void {
  const { session, renderLoop } = deps;
  const prevPos = session.getState().units[uid]?.position;
  const result = dispatchPlayerEmbarkCommand({ session, bus: deps.bus }, { unitId: uid, transportId });
  if (!result.ok) {
    deps.showNotification(result.message, 'warning');
    deps.audio.playCue('error');
    return;
  }
  // Boarding animation: slide cargo unit to transport hex before it disappears
  const transportUnit = session.getState().units[transportId];
  if (prevPos && transportUnit) {
    renderLoop.animateUnitSlide(
      { ...result.state.units[uid] ?? { id: uid } as Unit, position: prevPos },
      transportUnit.position,
    );
  }
  core.selectUnit(transportId);
  const tName = UNIT_DEFINITIONS[session.getState().units[transportId]?.type ?? 'transport'].name;
  deps.showNotification(`Unit loaded onto ${tName}.`, 'info');
  deps.audio.playCue('transportLoad');
}

export function createTransportCommands(
  deps: SelectionCommonDeps,
  core: SelectionCore,
  args: SelectionCommandArgs,
): Pick<SelectedUnitCommands, 'getTransportOptions' | 'getCargoBoardInfo' | 'onSelectCargoToUnload' | 'onCancelUnload' | 'getPirateAssaultAction' | 'onOpenPirateAssault' | 'onLoadTransport' | 'onUnloadTransport' | 'pendingUnloadUnitName'> {
  const { session, selection, renderLoop } = deps;
  const { pendingUnloadUnitName } = args;

  return {
    getTransportOptions: uid => {
      const state = session.getState();
      const selectedUnit = state.units[uid];
      const needs = selectedUnit ? getUnitCargoSize(selectedUnit) : 1;
      return Object.values(state.units)
        .filter(candidate => {
          const def = UNIT_DEFINITIONS[candidate.type];
          if ((def.domain ?? 'land') !== 'naval' || def.cargoCapacity === undefined
            || candidate.owner !== state.currentPlayer
            || !Number.isFinite(candidate.health) || candidate.health <= 0) {
            return false;
          }
          const check = canLoadUnitOntoTransport(state, uid, candidate.id);
          return check.ok || check.reason === 'no-capacity';
        })
        .sort((left, right) => left.id.localeCompare(right.id))
        .map(candidate => {
          const used  = getTransportCargoUsed(state, candidate.id);
          const cap   = getTransportCapacity(candidate);
          const free  = cap - used;
          const fits  = needs <= free;
          const suffix = !fits
            ? ` — needs ${needs} slots, ${free} remaining`
            : free - needs === 0
              ? ' — last slot'
              : ` — ${free} of ${cap} slots free`;
          return {
            transportId: candidate.id,
            label: `Load onto ${UNIT_DEFINITIONS[candidate.type].name}${suffix}`,
            disabled: !fits,
            tooltip: !fits
              ? `${UNIT_DEFINITIONS[selectedUnit?.type ?? 'warrior'].name} requires ${needs} cargo slots. A Galleon or larger transport is needed.`
              : undefined,
          };
        });
    },
    getCargoBoardInfo: transportId => getTransportCargo(session.getState(), transportId).map(cargoUnit => ({
      cargoUnitId: cargoUnit.id,
      label: UNIT_DEFINITIONS[cargoUnit.type].name,
      slotCost: getUnitCargoSize(cargoUnit),
      canUnload: !cargoUnit.hasActed && cargoUnit.movementPointsLeft > 0,
    })),
    onSelectCargoToUnload: (transportId, cargoUnitId) => {
      const range = getUnloadDestinations(session.getState(), transportId, cargoUnitId);
      selection.setPendingIntent({ kind: 'unload', transportId, cargoUnitId, range });
      renderLoop.setHighlights(range.map(coord => ({ coord, type: 'move' as const })));
      const cargoUnit = session.getState().units[cargoUnitId];
      const unitName = UNIT_DEFINITIONS[cargoUnit?.type ?? 'warrior'].name;
      core.selectUnit(transportId, { pendingUnloadUnitName: unitName });
    },
    onCancelUnload: () => {
      deps.clearUnloadState();
      renderLoop.clearHighlights();
      const currentlySelected = selection.getSelectedUnitId();
      if (currentlySelected) core.selectUnit(currentlySelected);
    },
    pendingUnloadUnitName,
    getPirateAssaultAction: uid => {
      const pending = findAvailablePirateHeadquartersAssault(session.getState(), session.getState().currentPlayer, uid);
      if (!pending) return null;
      const faction = getPirateWatersPresentation(session.getState(), session.getState().currentPlayer).factions
        .find(entry => entry.factionId === pending.factionId);
      return { factionId: pending.factionId, label: `Assault ${faction?.name ?? 'pirate'} enclave` };
    },
    onOpenPirateAssault: (factionId, uid) => deps.openPirateHeadquartersAssault(factionId, uid),
    onLoadTransport: (uid, transportId) => executeBoardTransport(deps, core, uid, transportId),
    onUnloadTransport: (transportId, cargoUnitId, destination) => {
      const tName = UNIT_DEFINITIONS[session.getState().units[transportId]?.type ?? 'transport'].name;
      const cName = UNIT_DEFINITIONS[session.getState().units[cargoUnitId]?.type ?? 'warrior'].name;
      const result = dispatchPlayerDisembarkCommand({ session, bus: deps.bus }, {
        transportId,
        unitId: cargoUnitId,
        to: destination,
      });
      if (!result.ok) {
        deps.showNotification(result.message, 'warning');
        deps.audio.playCue('error');
        return;
      }
      deps.clearUnloadState();
      renderLoop.animateUnitAppear(destination);
      // Stay on the transport so the player can unload remaining cargo
      core.selectUnit(transportId);
      deps.showNotification(`${cName} disembarked from ${tName}.`, 'info');
      deps.audio.playCue('transportUnload');
    },
  };
}
