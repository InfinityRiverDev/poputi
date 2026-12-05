import { calculateShares, type ChargeLine, type ShareAllocation } from "./shares.js";

export interface CataloguePrice {
  readonly id: string;
  readonly priceKopecks: number;
  readonly pricing: ChargeLine["pricing"];
}

export interface ProposalSelection {
  readonly catalogItemId: string;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly participantIds: readonly string[];
}

export interface PricedProposal extends ShareAllocation {
  readonly items: readonly (ProposalSelection & ChargeLine)[];
}

const zonedDateTime = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2})$/;

function scheduleTimestamp(value: string): number {
  const timestamp = Date.parse(value);
  const day = value.slice(0, 10);
  const midnight = Date.parse(day);
  if (!zonedDateTime.test(value) || !Number.isFinite(timestamp) || !Number.isFinite(midnight)
    || new Date(midnight).toISOString().slice(0, 10) !== day) {
    throw new RangeError("An activity time must be a valid ISO date-time with a time zone");
  }
  return timestamp;
}

/**
 * Resolves the proposed item IDs against the server-loaded catalogue for the
 * current agency. The returned items retain the exact prices used to calculate
 * the shares, so an already priced proposal does not depend on later changes.
 */
export function priceProposal(
  participantIds: readonly string[],
  selections: readonly ProposalSelection[],
  agencyCatalogue: readonly CataloguePrice[],
): PricedProposal {
  const prices = new Map(agencyCatalogue.map(item => [item.id, item]));
  if (prices.size !== agencyCatalogue.length) {
    throw new RangeError("The catalogue contains repeated item IDs");
  }

  const intervals = selections.map(({ catalogItemId, startsAt, endsAt, participantIds: beneficiaries }) => {
    const catalogueItem = prices.get(catalogItemId);
    if (!catalogueItem) {
      throw new RangeError("The selected item is not available in the agency catalogue");
    }

    const start = scheduleTimestamp(startsAt);
    const end = scheduleTimestamp(endsAt);
    if (start >= end) {
      throw new RangeError("An activity must end after it starts");
    }

    return {
      start,
      end,
      item: {
        catalogItemId,
        startsAt,
        endsAt,
        participantIds: [...beneficiaries],
        priceKopecks: catalogueItem.priceKopecks,
        pricing: catalogueItem.pricing,
      },
    };
  });

  const items = intervals.map(({ item }) => item);
  const allocation = calculateShares(participantIds, items);
  const busyUntil = new Map<string, number>();
  for (const { start, end, item } of intervals.sort((left, right) => left.start - right.start)) {
    for (const id of item.participantIds) {
      if (start < (busyUntil.get(id) ?? -Infinity)) {
        throw new RangeError("A participant has overlapping activities");
      }
      busyUntil.set(id, end);
    }
  }

  return { items, ...allocation };
}
