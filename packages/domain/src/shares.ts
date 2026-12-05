export interface ChargeLine {
  /** Unit price from the server-side agency catalogue. */
  readonly priceKopecks: number;
  readonly pricing: "per_group" | "per_person";
  readonly participantIds: readonly string[];
}

export interface ShareAllocation {
  readonly totalKopecks: number;
  readonly shares: readonly ParticipantShare[];
}

export interface ParticipantShare {
  readonly participantId: string;
  readonly amountKopecks: number;
}

/**
 * Splits shared costs equally among the listed beneficiaries and charges
 * personal costs in full. Earlier participant IDs in string sort order receive
 * the extra kopecks, so the result does not depend on the input array order.
 */
export function calculateShares(
  participantIds: readonly string[],
  lines: readonly ChargeLine[],
): ShareAllocation {
  const amounts = new Map([...participantIds].sort().map(id => [id, 0]));
  if (amounts.size === 0 || amounts.size !== participantIds.length || amounts.has("")) {
    throw new RangeError("The group must contain unique, non-empty participant IDs");
  }

  let totalKopecks = 0;
  for (const { priceKopecks, pricing, participantIds: beneficiaries } of lines) {
    if (!Number.isSafeInteger(priceKopecks) || priceKopecks < 0) {
      throw new RangeError("A catalogue price must be a non-negative safe integer in kopecks");
    }
    if (pricing !== "per_group" && pricing !== "per_person") {
      throw new RangeError("The catalogue pricing mode is unsupported");
    }

    const ids = [...new Set(beneficiaries)].sort();
    if (ids.length === 0 || ids.length !== beneficiaries.length || ids.some(id => !amounts.has(id))) {
      throw new RangeError("Each item must list unique participants from the group");
    }

    const shared = pricing === "per_group";
    const lineTotal = shared ? priceKopecks : priceKopecks * ids.length;
    totalKopecks += lineTotal;
    if (!Number.isSafeInteger(totalKopecks)) {
      throw new RangeError("The order total exceeds the safe kopeck range");
    }

    const base = shared ? Math.floor(priceKopecks / ids.length) : priceKopecks;
    const remainder = shared ? priceKopecks % ids.length : 0;
    ids.forEach((id, index) => {
      const previous = amounts.get(id)!;
      amounts.set(id, previous + base + (index < remainder ? 1 : 0));
    });
  }

  const shares = Array.from(amounts, ([participantId, amountKopecks]) => ({ participantId, amountKopecks }));
  return { totalKopecks, shares };
}
