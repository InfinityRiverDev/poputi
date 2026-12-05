import assert from "node:assert/strict";
import { test } from "node:test";
import { calculateShares, type ChargeLine } from "../src/shares.js";

const group = ["maria", "ilya", "anna"];

test("adds personal activities to each participant's fraction of a shared transfer", () => {
  const lines: ChargeLine[] = [
    { pricing: "per_group", priceKopecks: 300_000, participantIds: group },
    { pricing: "per_person", priceKopecks: 60_000, participantIds: ["anna", "maria"] },
    { pricing: "per_person", priceKopecks: 90_000, participantIds: ["ilya"] },
  ];

  const result = calculateShares(group, lines);
  assert.deepEqual(result, {
    totalKopecks: 510_000,
    shares: [
      { participantId: "anna", amountKopecks: 160_000 },
      { participantId: "ilya", amountKopecks: 190_000 },
      { participantId: "maria", amountKopecks: 160_000 },
    ],
  });
  assert.equal(result.shares.reduce((sum, share) => sum + share.amountKopecks, 0), result.totalKopecks);
});

test("distributes extra kopecks to beneficiaries in stable ID order", () => {
  const reversed = [...group].reverse();
  for (const beneficiaries of [group, reversed]) {
    assert.deepEqual(calculateShares(beneficiaries, [
      { pricing: "per_group", priceKopecks: 5, participantIds: beneficiaries },
    ]), {
      totalKopecks: 5,
      shares: [
        { participantId: "anna", amountKopecks: 2 },
        { participantId: "ilya", amountKopecks: 2 },
        { participantId: "maria", amountKopecks: 1 },
      ],
    });
  }
});

test("permits free items and retains participants with no charges", () => {
  assert.deepEqual(calculateShares(group, [
    { pricing: "per_person", priceKopecks: 0, participantIds: ["anna"] },
  ]), {
    totalKopecks: 0,
    shares: [
      { participantId: "anna", amountKopecks: 0 },
      { participantId: "ilya", amountKopecks: 0 },
      { participantId: "maria", amountKopecks: 0 },
    ],
  });
});

test("rejects fractional, negative and unsafe catalogue prices", () => {
  for (const priceKopecks of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity]) {
    assert.throws(() => calculateShares(group, [
      { pricing: "per_group", priceKopecks, participantIds: group },
    ]), /catalogue price/);
  }
  assert.throws(() => calculateShares(group, [
    { pricing: "invalid" as ChargeLine["pricing"], priceKopecks: 100, participantIds: group },
  ]), /pricing mode/);
});

test("rejects empty or repeated IDs and beneficiaries outside the group", () => {
  assert.throws(() => calculateShares([], []), /group must contain/);
  assert.throws(() => calculateShares(["anna", "anna"], []), /group must contain/);
  assert.throws(() => calculateShares([""], []), /group must contain/);
  for (const participantIds of [[], ["anna", "anna"], ["anna", "stranger"]]) {
    assert.throws(() => calculateShares(group, [
      { pricing: "per_group", priceKopecks: 100, participantIds },
    ]), /unique participants from the group/);
  }
});

test("rejects multiplication and aggregation outside the safe kopeck range", () => {
  assert.throws(() => calculateShares(group, [
    { pricing: "per_person", priceKopecks: Number.MAX_SAFE_INTEGER, participantIds: group },
  ]), /exceeds the safe kopeck range/);
  assert.throws(() => calculateShares(group, [
    { pricing: "per_group", priceKopecks: Number.MAX_SAFE_INTEGER, participantIds: group },
    { pricing: "per_person", priceKopecks: 1, participantIds: ["anna"] },
  ]), /exceeds the safe kopeck range/);
});
