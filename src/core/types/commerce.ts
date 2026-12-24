import type { ResourceType } from './resources';
import type { HexCoord } from '@/kernel/hex';
import type { Draft } from '@/kernel/immutability';

/** A commissioned short passage with two authored water approaches. */
export interface FreightPassage {
  readonly id: string;
  readonly ownerId: string;
  readonly open: boolean;
  readonly allowedOperatorIds: readonly string[];
  readonly approaches: readonly [HexCoord, HexCoord];
}

/** Optional local freight objective. The delivery and operating milestones are independent of victory. */
export interface FreightProject {
  readonly ownerId: string;
  readonly homeCityId: string;
  readonly goodId: TradeGoodId;
  readonly buildingId: string;
  readonly firstDelivery?: { readonly round: number; readonly quantity: number; readonly supplierCityId: string };
  readonly firstFueledRound?: number;
  /** Actual city production credited on the first fueled round, if a build accepted it. */
  readonly firstFueledBuild?: { readonly itemId: string; readonly applied: number };
}

/**
 * Stable, opaque commerce identifier (#1505 MR08). Never parse it — resolve the definition through
 * the trade-good catalog. Declared here so a persisted/leaf shape can name a good without importing
 * the runtime catalog; `src/systems/trade-good-definitions.ts` re-exports it type-only.
 */
export type TradeGoodId = string;

/**
 * One hard-material requirement row (#1506 MR09).
 *
 * The editable authority is each `Building`/`TrainableUnitEntry`'s `materialCosts`; the legacy
 * `resourceRequired` list is a derived projection while the remaining consumers migrate. A row must
 * name a known stored-quantity good with a `material` use and a positive safe-integer quantity.
 */
export interface MaterialCostRow {
  readonly goodId: TradeGoodId;
  readonly quantity: number;
}

/** Native/imported provenance split of stored stock or of a reservation. */
export interface ReserveBalance {
  readonly native: number;
  readonly imported: number;
}

/** The provenance split a reservation has locked. */
export interface ReserveAllocation {
  readonly native: number;
  readonly imported: number;
}

/** The production consumer a commitment belongs to (#1506 MR09). */
export interface ProductionMaterialRef {
  readonly ownerCivId: string;
  readonly cityId: string;
  /** Advances whenever the city's active occurrence changes, including identical adjacent units. */
  readonly occurrence: number;
  readonly itemId: string;
}

export type ReservationReason = 'active-production' | 'migration-grant' | 'protected-reserve';

export interface ReserveReservation {
  readonly id: string;
  readonly goodId: TradeGoodId;
  readonly ownerCivId: string;
  readonly amount: number;
  readonly reason: ReservationReason;
  /** Locked at reservation time: free imported first, then free native. */
  readonly allocation: ReserveAllocation;
  /** Required for `active-production` and `migration-grant`. */
  readonly consumer?: ProductionMaterialRef;
  /**
   * The restricted transition-assistance portion of `allocation.imported` (#1506 MR09). Only the
   * historical migration may create it; it is consumed first and expires on release.
   */
  readonly migrationGrantImported?: number;
}

/** A purchased manifest that will occupy storage on arrival. It is not usable stock yet. */
export interface IncomingClaim {
  readonly id: string;
  readonly goodId: TradeGoodId;
  readonly ownerCivId: string;
  readonly amount: number;
  readonly routeId?: string;
}

export interface ReserveLedger {
  readonly balances: Readonly<Record<TradeGoodId, ReserveBalance>>;
  readonly reservations: readonly ReserveReservation[];
  readonly incoming: readonly IncomingClaim[];
  /** #1506 MR09: the turn this civ last accrued native stock; prevents replaying the phase. */
  readonly lastAccruedTurn?: number;
}

/** One active production item's snapshot of hard terms and the reservations that hold them. */
export interface ActiveMaterialCommitment {
  readonly ref: ProductionMaterialRef;
  readonly recipe: readonly MaterialCostRow[];
  /** Optional finite soft-material rows reserved alongside the hard recipe (#1507 MR10). */
  readonly softRows?: readonly MaterialCostRow[];
  readonly reservationIds: readonly string[];
}

/** Frozen optional soft-discount terms for the active occurrence (#1507 MR10). */
export interface ActiveSoftMaterialTerms {
  readonly itemId: string;
  readonly occurrence: number;
  /** Combined multiplier after the shared floor; 1 means no soft term. */
  readonly multiplier: number;
  /** Stock rows actually reserved for this occurrence. */
  readonly rows: readonly MaterialCostRow[];
  /** Circular Manufacturing advantages used without stock. */
  readonly substitutions: readonly ResourceType[];
}

/** Per-city occurrence identity for material commitments (#1506 MR09). */
export interface CityProductionMaterials {
  /** Advances for every successful queue edit. */
  readonly queueRevision: number;
  /** Advances when the active occurrence changes — not on tail edits. */
  readonly activeOccurrence: number;
  readonly commitment: ActiveMaterialCommitment | null;
  /** Frozen soft terms for the active item; absent means no frozen term (old saves included). */
  readonly softTerms?: ActiveSoftMaterialTerms | null;
}

/**
 * Neutral bookkeeping for a city that has never held a material commitment. A pure literal with no
 * imports, so city creation and save migration share one starting state without a core → system edge.
 */
export function createNeutralCityProductionMaterials(): Draft<CityProductionMaterials> {
  return { queueRevision: 0, activeOccurrence: 0, commitment: null, softTerms: null };
}

/**
 * Persisted commerce state (#1499 MR02, `src/core/types/commerce.ts`).
 *
 * Declared in this leaf rather than the `src/core/types.ts` compatibility barrel, which is
 * shrink-only (#1361).
 *
 * Both lists are plain data:
 * - `resourceExportGrants` are directional seller→buyer grants of one strategic resource. MR02 adds
 *   only the data model and its writers/queries; the player controls ship with cargo purchases in
 *   MR12, so nothing here is advertised in the UI yet.
 * - `routeAllowances` are the recorded route-only transition allowances for trade assignments that
 *   predate the permission model. Each covers exactly one route id and expires at a recorded turn
 *   boundary; it authorizes neither a new assignment nor a resource purchase.
 */
export interface CommerceResourceExportGrant {
  /** The civilization that may export the resource. */
  readonly grantorCivId: string;
  /** The civilization allowed to receive it. */
  readonly granteeCivId: string;
  readonly resource: ResourceType;
}

export interface CommerceRouteAllowance {
  /** The single route this allowance covers. A different route id is never covered. */
  readonly routeId: string;
  /** The route owner the allowance was recorded for (hot-seat safe). */
  readonly civId: string;
  readonly grantedOnTurn: number;
  /** The allowance stops granting commerce once `state.turn >= expiresOnTurn`. */
  readonly expiresOnTurn: number;
}

/**
 * #1508 MR11: a good-keyed seller policy. It is deliberately not a `ResourceType` grant: offers and
 * policies must work for a producer-backed good that never came from a map deposit. A policy with no
 * partners offers nothing; the protected reserve is counted before exportable surplus is derived.
 */
export interface CommerceResourcePolicy {
  readonly civId: string;
  readonly goodId: TradeGoodId;
  /** Native units withheld from export after active domestic commitments. */
  readonly protectedReserve: number;
  /** Civilizations explicitly allowed to receive this good from `civId`. */
  readonly partnerCivIds: readonly string[];
  /** Optional per-unit tariff, itemized separately from the seller's unit price. */
  readonly tariffPerUnit?: number;
  /** Required when `tariffPerUnit` is positive. */
  readonly tariffRecipientCivId?: string;
  /** Continuing-access luxury service slots the seller will promise this round. */
  readonly serviceAllotments?: number;
}

/** One delivered luxury-service coverage window. */
export interface LuxuryCoverage {
  readonly goodId: TradeGoodId;
  /** The last turn this coverage is active (inclusive). */
  readonly expiresOnTurn: number;
  /** Suppliers whose deliveries currently extend this good's coverage. */
  readonly supplierCivIds: readonly string[];
}

/** Per-civ delivered luxury coverage. Native access is not stored here. */
export interface LuxuryServiceState {
  readonly coverageByGood: Readonly<Record<TradeGoodId, LuxuryCoverage>>;
}

export type FuelYieldDelta = Readonly<Partial<Record<'food' | 'production' | 'gold' | 'science', number>>>;

/** #1512 MR15: optional industrial fuel demand and graceful fallback output. */
export interface FuelDemand {
  readonly goodId: TradeGoodId;
  readonly unitsPerRound: number;
  readonly poweredYields?: FuelYieldDelta;
  readonly fallbackYields: FuelYieldDelta;
}

export type MarketPriceBand = 'abundant' | 'normal' | 'tight' | 'capped';

/**
 * One public posted-price offer in a round snapshot. It contains only what an eligible buyer may
 * see: the supplier, good, band, price, itemized tariff and available units. It never carries hidden
 * supply or a private buyer term.
 */
export interface CommerceMarketOffer {
  readonly offerId: string;
  readonly supplierCivId: string;
  readonly goodId: TradeGoodId;
  readonly turn: number;
  readonly band: MarketPriceBand;
  /** Seller's unit price before the itemized tariff. */
  readonly unitPrice: number;
  readonly available: number;
  readonly tariffPerUnit: number;
  readonly tariffRecipientCivId?: string;
  readonly eligibleBuyerCivIds: readonly string[];
}

export interface MarketProcurementPolicy {
  /** Inclusive maximum total unit cost (seller price + tariff). */
  readonly maxUnitPrice: number;
  /** Gold that must remain after the purchase. */
  readonly treasuryFloor: number;
  /** Shared per-round purchase allowance for every route of this civilization. */
  readonly roundBudget?: number;
  /** Amount already spent this round; reset by the once-per-round offer snapshot. */
  readonly spentThisTurn?: number;
}

/** One standing buyer target on a route. Several orders share the route's cargo capacity. */
export interface ResourceProcurementOrder {
  readonly goodId: TradeGoodId;
  /** Desired stored + incoming quantity; cargo already bought counts toward it. */
  readonly targetQuantity: number;
  /** Inclusive maximum total unit cost for this good (seller price + tariff). */
  readonly maxUnitPrice: number;
}

export interface ResourceProcurementTerms {
  readonly orders: readonly ResourceProcurementOrder[];
  /** Optional conservative detour allowance for this route's legs. */
  readonly detourRounds?: number;
}

/** One paid claim in a route's manifest. The claim is incoming stock, never usable yet. */
export interface ResourceManifestItem {
  readonly claimId: string;
  readonly goodId: TradeGoodId;
  readonly quantity: number;
  readonly unitPrice: number;
  readonly paid: number;
  readonly sellerCivId: string;
  /** Present for a luxury service bundle; activates coverage on home delivery. */
  readonly serviceTurns?: number;
}

export interface FreightVoyagePort {
  readonly cityId: string;
  readonly ownerCivId: string;
  readonly regionKey?: string;
}

/** One authorized entry and its required exit. A completed crossing is retained until settlement. */
export interface FreightVoyageCrossing {
  readonly passageId: string;
  readonly passageOwnerCivId: string;
  readonly passageHex: string;
  readonly exitHex: string;
  readonly crossed: boolean;
}

export interface FreightVoyageInTransit {
  readonly supplier: FreightVoyagePort;
  readonly home: FreightVoyagePort;
  readonly crossing?: FreightVoyageCrossing;
}

/** Historical evidence for one manifest issuance that reached its intended home. */
export interface FreightVoyageReceipt {
  readonly routeId: string;
  readonly carrierUnitId: string;
  readonly buyerCivId: string;
  readonly operatorCivId: string;
  readonly supplier: FreightVoyagePort;
  readonly home: FreightVoyagePort;
  readonly passageId: string;
  readonly passageOwnerCivId: string;
  readonly purchaseTurn: number;
  readonly completedRound: number;
  readonly stock: readonly { readonly goodId: TradeGoodId; readonly quantity: number }[];
}

/** A route's persisted, owned cargo. It is created at supplier loading and cleared at home delivery. */
export interface ResourceManifest {
  readonly ownerCivId: string;
  readonly routeId: string;
  readonly carrierUnitId: string;
  readonly destinationCityId: string;
  readonly purchaseTurn: number;
  readonly items: readonly ResourceManifestItem[];
  /** Optional provenance from loading a freight hull with stock. Older cargo settles without it. */
  readonly freightVoyage?: FreightVoyageInTransit;
}

/**
 * Persisted once-per-round market snapshot (#1508 MR11). `serviceCursorByOffer` is retained across
 * rounds so a scarce unit rotates between eligible buyers instead of starving the higher id.
 */
export interface CommerceMarketState {
  readonly turn: number;
  readonly offers: readonly CommerceMarketOffer[];
  readonly serviceCursorByOffer: Readonly<Record<string, number>>;
  readonly servedByOffer?: Readonly<Record<string, readonly string[]>>;
  readonly procurementByCiv?: Readonly<Record<string, MarketProcurementPolicy>>;
}

export interface CommercePermissionsState {
  readonly resourceExportGrants: readonly CommerceResourceExportGrant[];
  readonly routeAllowances: readonly CommerceRouteAllowance[];
  /** #1508 MR11: good-keyed seller policies. Absent on older saves. */
  readonly resourcePolicies?: readonly CommerceResourcePolicy[];
}

/**
 * Why a trade route's service is interrupted (#1503 MR06). Declared in this leaf rather than the
 * shrink-only barrel (#1361):
 *
 * - `blocked` is a physical obstruction on the committed path;
 * - `blockaded` is a canonical blockade of an endpoint city.
 *
 * Both are derived from authoritative world facts — neither is a random loss. The value is recorded
 * on the route (`TradeRoute.notifiedInterruption`) so a stationary obstruction is announced once.
 */
export type TradeRouteInterruptionReason = 'blocked' | 'blockaded';

/**
 * What a trade route is *for* (#1504 MR07). Declared in this leaf rather than the shrink-only barrel
 * (#1361). The definition-driven catalog that names each mode's recipient and requirement lives in
 * `src/systems/trade-route-modes.ts`; this is only the stable identifier persisted on the route.
 *
 * A route from before modes shipped has no `mode` and runs `commerce` (the pre-MR07 behavior), so an
 * old save needs no migration.
 */
export type TradeRouteModeId = 'commerce' | 'domestic-food' | 'domestic-production' | 'research-exchange';
