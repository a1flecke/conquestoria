import { owned } from '../helpers/owned-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { EventBus, announced } from '@/kernel/event-bus';
import { acceptDiplomaticRequest, applyDiplomaticAction } from '@/domain/diplomacy/diplomacy.commands';
import { recordDominationPoliticalReport } from '@/domain/victory/domination-intel.commands';
import { recordDominationDefeat } from '@/domain/victory/domination-intel.commands';
import { eliminateCivilization } from '@/systems/civilization-elimination-system';
import { makeLivenessGame, withoutOwnedAssets } from './helpers/civilization-liveness-fixture';
import { makeVassalageFixture } from './helpers/vassalage-fixture';
import { hexKey } from '@/kernel/hex-utils';
import { createUnit } from '@/domain/units/unit-creation.commands';

describe('Domination earned intelligence', () => {
  it('records only direct vassalage facts already known by the observing civilization', () => {
    const bus = new EventBus();
    const pending = announced(bus, applyDiplomaticAction(makeVassalageFixture(), 'vassal', 'overlord', 'offer_vassalage')).state;
    const accepted = announced(bus, acceptDiplomaticRequest(pending, 'overlord', fixtureValue(pending.pendingDiplomacyRequests![0]).id)).state;
    owned(accepted.civilizations, 'third').knownCivilizations = ['overlord'];
    owned(accepted.civilizations, 'vassal').knownCivilizations = ['overlord'];

    const recorded = recordDominationPoliticalReport(accepted, 'third', 'overlord');

    expect(recorded).not.toBe(accepted);
    expect(recorded.dominationIntel?.third?.reportsByContenderId.overlord).toEqual({
      contenderId: 'overlord',
      observedTurn: accepted.turn,
      contenderRole: 'independent',
      directVassalIds: [],
      defeatedCivIds: [],
    });
    expect(accepted.dominationIntel).toEqual({});
  });

  it('records the terminal fact for an eliminated participant and its attributed conqueror', () => {
    const before = makeLivenessGame();
    const assetless = withoutOwnedAssets(before, 'ai-1');
    const eliminated = eliminateCivilization(assetless, 'ai-1', 'player');
    if (!eliminated.eliminated) throw new Error('fixture requires an elimination');

    const recorded = recordDominationDefeat(before, eliminated.state, {
      civId: 'ai-1',
      eliminatedBy: 'player',
    });

    expect(recorded.dominationIntel?.player?.defeatsByCivId['ai-1']).toEqual({
      civId: 'ai-1',
      civName: fixtureValue(before.civilizations['ai-1']).name,
      observedTurn: before.turn,
      defeatedById: 'player',
      source: 'participant',
    });
    expect(recorded.dominationIntel?.['ai-1']?.defeatsByCivId['ai-1']).toMatchObject({
      source: 'participant',
    });
    expect(eliminated.state.dominationIntel).toEqual({});
  });

  it('credits a known third-party witness only when it saw the decisive lost city', () => {
    const before = makeVassalageFixture();
    const city = before.cities[fixtureValue(fixtureValue(before.civilizations.vassal).cities[0])];
    owned(owned(before.civilizations, 'third'), 'visibility').tiles[hexKey(fixtureValue(city).position)] = 'visible';
    const assetless = withoutOwnedAssets(before, 'vassal');

    const witnessed = recordDominationDefeat(before, assetless, {
      civId: 'vassal',
      eliminatedBy: 'overlord',
    });

    expect(witnessed.dominationIntel?.third?.defeatsByCivId.vassal).toMatchObject({
      civId: 'vassal',
      defeatedById: 'overlord',
      source: 'witness',
    });
  });

  it('does not credit a third party from hidden final-state absence', () => {
    const before = makeVassalageFixture();
    const assetless = withoutOwnedAssets(before, 'vassal');

    const recorded = recordDominationDefeat(before, assetless, {
      civId: 'vassal',
      eliminatedBy: 'overlord',
    });

    expect(recorded.dominationIntel?.third).toBeUndefined();
  });

  it('credits a contact who saw the last surviving settler', () => {
    const before = makeVassalageFixture();
    const vassal = owned(before.civilizations, 'vassal');
    const formerUnit = before.units[fixtureValue(fixtureValue(vassal).units[0])]!;
    const cityId = fixtureValue(vassal).cities[0]!;
    delete before.cities[cityId];
    for (const unitId of fixtureValue(vassal).units) delete before.units[unitId];
    const settler = createUnit('settler', 'vassal', formerUnit.position, before.idCounters);
    before.units[settler.id] = settler;
    fixtureValue(vassal).cities = [];
    fixtureValue(vassal).units = [settler.id];
    owned(owned(before.civilizations, 'third'), 'visibility').tiles[hexKey(settler.position)] = 'visible';
    const assetless = withoutOwnedAssets(before, 'vassal');

    const recorded = recordDominationDefeat(before, assetless, {
      civId: 'vassal',
      eliminatedBy: 'overlord',
    });

    expect(recorded.dominationIntel?.third?.defeatsByCivId.vassal).toMatchObject({
      civId: 'vassal',
      defeatedById: 'overlord',
      source: 'witness',
    });
  });

  it('skips eliminated observers and ignores dead settlers when recording domination intel', () => {
    const before = makeVassalageFixture();
    const thirdElim = {
      ...before,
      civilizations: {
        ...before.civilizations,
        third: { ...fixtureValue(before.civilizations.third), isEliminated: true },
      },
    };
    const report = recordDominationPoliticalReport(thirdElim, 'third', 'overlord');
    expect(report).toBe(thirdElim);

    const vassal = owned(before.civilizations, 'vassal');
    const formerUnit = before.units[fixtureValue(fixtureValue(vassal).units[0])]!;
    const cityId = fixtureValue(vassal).cities[0]!;
    delete before.cities[cityId];
    for (const unitId of fixtureValue(vassal).units) delete before.units[unitId];
    const deadSettler = { ...createUnit('settler', 'vassal', formerUnit.position, before.idCounters), health: 0 };
    before.units[deadSettler.id] = deadSettler;
    fixtureValue(vassal).cities = [];
    fixtureValue(vassal).units = [deadSettler.id];
    owned(owned(before.civilizations, 'third'), 'visibility').tiles[hexKey(deadSettler.position)] = 'visible';
    const assetless = withoutOwnedAssets(before, 'vassal');

    const recorded = recordDominationDefeat(before, assetless, {
      civId: 'vassal',
      eliminatedBy: 'overlord',
    });
    expect(recorded.dominationIntel?.third).toBeUndefined();

    const nanSettlerBefore = {
      ...before,
      units: { ...before.units, [deadSettler.id]: { ...deadSettler, health: Number.NaN } },
    };
    const recordedNan = recordDominationDefeat(nanSettlerBefore, assetless, {
      civId: 'vassal',
      eliminatedBy: 'overlord',
    });
    expect(recordedNan.dominationIntel?.third).toBeUndefined();
  });
});
