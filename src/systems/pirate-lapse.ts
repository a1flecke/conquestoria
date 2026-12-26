import type {
  PirateContractState,
  PirateState,
  PirateSuppressionRecord,
  PirateTributeRecord,
} from '@/core/pirate-state';

/**
 * #1985: whether each pirate record that lapses by turn is still in force at `turn`. The one rule for each, read by
 * the pirate round, by the round boundary (`pruneLapsedPirateRecords`) and by a load (`normalizePirateState`), so a
 * reload of a turn holds exactly the agreements a live game holds at it.
 */
export function isPirateContractInForce(contract: Pick<PirateContractState, 'expiresAfterRound'>, turn: number): boolean {
  return Number.isFinite(contract.expiresAfterRound) && Number.isFinite(turn) && contract.expiresAfterRound > turn;
}

export function isPirateTributeInForce(record: Pick<PirateTributeRecord, 'protectedUntilRound'>, turn: number): boolean {
  return Number.isFinite(record.protectedUntilRound) && Number.isFinite(turn) && record.protectedUntilRound > turn;
}

export function isPirateSuppressionInForce(record: Pick<PirateSuppressionRecord, 'expiresAfterRound'>, turn: number): boolean {
  return Number.isFinite(record.expiresAfterRound) && Number.isFinite(turn) && record.expiresAfterRound > turn;
}

/**
 * Drops the contracts, tribute protection and pressure suppression no longer in force at `turn`. Called as the turn
 * advances (`finalization`), so an agreement ending with the new turn does not linger through the round that follows:
 * a lingering contract refused a fresh hire of its flotilla and fed the AI's hostility check, while a reload dropped it.
 */
export function pruneLapsedPirateRecords(pirates: PirateState | undefined, turn: number): PirateState | undefined {
  if (!pirates) return pirates;
  let factions = pirates.factions;
  for (const [factionId, faction] of Object.entries(pirates.factions)) {
    const contract = faction.contract && !isPirateContractInForce(faction.contract, turn) ? null : faction.contract;
    const lapsedTribute = Object.values(faction.tributeByCiv).some(record => !isPirateTributeInForce(record, turn));
    if (contract === faction.contract && !lapsedTribute) continue;
    factions = {
      ...factions,
      [factionId]: {
        ...faction,
        contract,
        tributeByCiv: lapsedTribute
          ? Object.fromEntries(Object.entries(faction.tributeByCiv).filter(([, record]) => isPirateTributeInForce(record, turn)))
          : faction.tributeByCiv,
      },
    };
  }
  const suppression = pirates.pressure.suppression.every(record => isPirateSuppressionInForce(record, turn))
    ? pirates.pressure.suppression
    : pirates.pressure.suppression.filter(record => isPirateSuppressionInForce(record, turn));
  if (factions === pirates.factions && suppression === pirates.pressure.suppression) return pirates;
  return { ...pirates, factions, pressure: { ...pirates.pressure, suppression } };
}
