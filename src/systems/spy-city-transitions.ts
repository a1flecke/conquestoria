import type { GameState, Spy } from '@/core/types';

/**
 * #1934: what a city's change of hands or removal does to the spies working inside it, applied by the step that makes
 * the change, so no round ends with a spy infiltrated in its own city or in a city that is gone
 * (espionage-spy-integrity). The espionage turn's own recall and auto-exfiltration stay as the backstop.
 */

function isWorkingInside(spy: Spy, cityId: string): boolean {
  return (spy.status === 'stationed' || spy.status === 'on_mission')
    && (spy.targetCityId === cityId || spy.infiltrationCityId === cityId);
}

/**
 * A city that changes hands takes the new owner's own spies out of it at once.
 *
 * A spy stationed or on a mission in a city is infiltrated there; once its own civ holds the city it is home, not
 * infiltrated. `autoExfiltrateDisplacedSpies` used to catch this only at the spy owner's next espionage turn, so a
 * capture later in the round left a spy "infiltrated in its own city" (espionage-spy-integrity) and could offer a
 * mission against the civ's own city. The spy comes out as auto-exfiltration leaves it: on a five-turn cooldown.
 * Other civs' spies still leave at their owner's espionage turn, which tells that owner why.
 */
export function withdrawOwnSpiesFromCity(state: GameState, cityId: string, newOwnerId: string): GameState {
  const civEspionage = state.espionage?.[newOwnerId];
  if (!civEspionage) return state;
  const inCity = Object.values(civEspionage.spies).filter(spy => isWorkingInside(spy, cityId));
  if (inCity.length === 0) return state;
  const spies = { ...civEspionage.spies };
  for (const spy of inCity) {
    const { debriefUntilTurn: _abandonedDebrief, ...rest } = spy;
    spies[spy.id] = {
      ...rest,
      status: 'cooldown',
      cooldownTurns: 5,
      targetCivId: null,
      targetCityId: null,
      infiltrationCityId: null,
      cityVisionTurnsLeft: 0,
      currentMission: null,
      position: null,
    };
  }
  return { ...state, espionage: { ...state.espionage, [newOwnerId]: { ...civEspionage, spies } } };
}

/**
 * A city leaving the map recalls every civ's spy working inside it, as `recallSpiesFromLostTargets` did only at the
 * spy owner's next espionage turn: the spy is idle again, with no target. A spy embedded in its own city is left to
 * that turn, which puts it on cooldown.
 */
export function recallSpiesFromRemovedCity(state: GameState, cityId: string): GameState {
  if (!state.espionage) return state;
  let espionage = state.espionage;
  for (const [civId, civEspionage] of Object.entries(state.espionage)) {
    const inCity = Object.values(civEspionage.spies).filter(spy => isWorkingInside(spy, cityId));
    if (inCity.length === 0) continue;
    const spies = { ...civEspionage.spies };
    for (const spy of inCity) {
      const { debriefUntilTurn: _abandonedDebrief, ...rest } = spy;
      spies[spy.id] = {
        ...rest,
        status: 'idle',
        targetCivId: null,
        targetCityId: null,
        infiltrationCityId: null,
        cityVisionTurnsLeft: 0,
        currentMission: null,
        position: null,
      };
    }
    espionage = { ...espionage, [civId]: { ...civEspionage, spies } };
  }
  return espionage === state.espionage ? state : { ...state, espionage };
}
