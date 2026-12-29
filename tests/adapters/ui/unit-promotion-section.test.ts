/** @vitest-environment jsdom */
import { describe, expect, it } from 'vitest';
import type { GameState, Unit, UnitType } from '@/core/types';
import { processPreparedAITurn } from '@/engine/ai/basic-ai';
import { prepareMajorCivStrategicPlan } from '@/engine/ai/ai-prepared-turn';
import { createNewGame } from '@/engine/setup/game-state';
import { EventBus } from '@/kernel/event-bus';
import { applyCombatOutcomeToState } from '@/systems/combat-reward-system';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { applyUnitUpgradeToState } from '@/systems/unit-upgrade-system';
import { applyUnitPromotion } from '@/domain/units/promotions.commands';
import { renderSelectedUnitInfo } from '@/adapters/ui/selected-unit-info';

const counters = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });
function veteran(type: UnitType, owner: string, id: string, extra: Partial<Unit> = {}): Unit {
  return { ...createUnit(type, owner, { q: 3, r: 3 }, counters()), id, experience: 10, ...extra };
}
function world(unit: Unit): GameState {
  const base = createNewGame(undefined, 'promotion-panel', 'small');
  return { ...base, currentPlayer: 'player', units: { ...base.units, [unit.id]: unit } };
}

describe('#2346 the promotion button', () => {
  it('opens the choices, records the tapped one and lists it', () => {
    let state = world(veteran('swordsman', 'player', 'vet'));
    const panel = document.createElement('div');
    const render = () => renderSelectedUnitInfo(panel, state, 'vet', {
      onClose: () => {},
      onChoosePromotion: (unitId, promotionId) => {
        const chosen = applyUnitPromotion(state, unitId, promotionId);
        if (chosen.ok) state = chosen.state;
        render();
      },
    });
    render();

    panel.querySelector<HTMLButtonElement>('[data-action="choose-promotion"]')!.click();
    expect(panel.querySelectorAll('[data-promotion]')).toHaveLength(6);
    panel.querySelector<HTMLButtonElement>('[data-promotion="guardian"]')!.click();

    expect(panel.querySelector('[data-unit-promotions]')!.textContent).toContain('Guardian');
    expect(panel.querySelector('[data-action="choose-promotion"]')).toBeNull();
  });

  it("shows nothing about another player's unit", () => {
    const state = world(veteran('swordsman', 'ai-1', 'theirs', { promotions: ['guardian'], experience: 50 }));
    const panel = document.createElement('div');
    renderSelectedUnitInfo(panel, state, 'theirs', { onClose: () => {}, onChoosePromotion: () => {} });
    expect(panel.querySelector('[data-unit-promotions]')).toBeNull();
    expect(panel.textContent).not.toContain('Guardian');
  });
});

describe('#2346 elsewhere', () => {
  it('keeps promotions through an upgrade', () => {
    const base = world(veteran('warrior', 'player', 'vet', { promotions: ['vanguard'] }));
    const city = foundCity('player', { q: 3, r: 3 }, base.map, counters());
    const civ = base.civilizations.player!;
    const state = {
      ...base,
      cities: { [city.id]: city },
      civilizations: { ...base.civilizations, player: { ...civ, cities: [city.id], units: ['vet'], gold: 9999, techState: { ...civ.techState, completed: ['stone-weapons', 'bronze-working'] } } },
    };
    const result = applyUnitUpgradeToState(state, 'vet', 'spearman');
    expect(result.upgraded).toBe(true);
    expect(result.state.units.vet).toMatchObject({ type: 'spearman', promotions: ['vanguard'] });
  });

  it('says a choice is available in the reward notification when the kill earns a rank', () => {
    const attacker = veteran('warrior', 'player', 'attacker', { experience: 0 });
    const defender = veteran('warrior', 'ai-1', 'defender', { experience: 0 });
    const base = world(attacker);
    const applied = applyCombatOutcomeToState({ ...base, units: { attacker, defender } }, {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false, attackerStrength: 10, defenderStrength: 10,
      attackerPosition: attacker.position, defenderPosition: defender.position,
    }, 64);
    expect(applied.rewards[0]!.message).toContain('Promotion available');
  });

  it('has an AI choose on its own turn, the same way every time', () => {
    const state = world(veteran('knight', 'ai-1', 'raider', { experience: 25 }));
    const run = () => {
      const turn = structuredClone(state);
      return processPreparedAITurn(turn, prepareMajorCivStrategicPlan(turn, 'ai-1'), new EventBus()).state.units.raider?.promotions;
    };
    expect(run()).toEqual(['vanguard', 'hunter']);
    expect(run()).toEqual(run());
  });
});
