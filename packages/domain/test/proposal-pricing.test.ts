import assert from "node:assert/strict";
import { test } from "node:test";
import { priceProposal, type CataloguePrice } from "../src/proposal-pricing.js";

const group = ["anna", "ilya", "maria"];
const catalogue: CataloguePrice[] = [
  { id: "transfer", priceKopecks: 300_000, pricing: "per_group" },
  { id: "excursion", priceKopecks: 60_000, pricing: "per_person" },
  { id: "rafting", priceKopecks: 90_000, pricing: "per_person" },
];
const transfer = { startsAt: "2027-06-11T09:00:00+03:00", endsAt: "2027-06-11T11:00:00+03:00" };
const activity = { startsAt: "2027-06-11T08:00:00Z", endsAt: "2027-06-11T09:30:00Z" };

test("prices proposal selections from the agency catalogue and snapshots their prices", () => {
  const beneficiaries = ["ilya"];
  const selectionFromCaller = {
    ...activity, catalogItemId: "rafting", participantIds: beneficiaries, priceKopecks: 1, pricing: "per_group",
  };
  const result = priceProposal(group, [
    { ...transfer, catalogItemId: "transfer", participantIds: group },
    { ...activity, catalogItemId: "excursion", participantIds: ["anna", "maria"] },
    selectionFromCaller,
  ], catalogue);

  assert.equal(result.totalKopecks, 510_000);
  assert.deepEqual(result.shares, [
    { participantId: "anna", amountKopecks: 160_000 },
    { participantId: "ilya", amountKopecks: 190_000 },
    { participantId: "maria", amountKopecks: 160_000 },
  ]);
  beneficiaries[0] = "maria";
  assert.deepEqual(result.items[2], {
    ...activity, catalogItemId: "rafting", participantIds: ["ilya"], priceKopecks: 90_000, pricing: "per_person",
  });
});

test("rejects selections absent from the trusted agency catalogue", () => {
  assert.throws(() => priceProposal(group, [
    { ...activity, catalogItemId: "another-agency-offer", participantIds: group },
  ], catalogue), /not available in the agency catalogue/);
});

test("rejects ambiguous prices when a catalogue repeats an item ID", () => {
  assert.throws(() => priceProposal(group, [
    { ...transfer, catalogItemId: "transfer", participantIds: group },
  ], [...catalogue, { id: "transfer", priceKopecks: 1, pricing: "per_group" }]), /repeated item IDs/);
});

test("detects overlapping activities for the same person even with different time zones", () => {
  assert.throws(() => priceProposal(group, [
    { ...activity, catalogItemId: "rafting", participantIds: ["ilya"] },
    { ...transfer, endsAt: "2027-06-11T11:01:00+03:00", catalogItemId: "transfer", participantIds: group },
  ], catalogue), /overlapping activities/);
});

test("requires explicit time zones, a valid calendar date and a positive interval", () => {
  const valid = { ...activity, catalogItemId: "rafting", participantIds: ["ilya"] };
  for (const startsAt of ["2027-06-11T08:00:00", "2027-02-30T08:00:00Z", "2027-06-10T24:00:00Z"]) {
    assert.throws(() => priceProposal(group, [{ ...valid, startsAt }], catalogue), /valid ISO date-time/);
  }
  assert.throws(() => priceProposal(group, [
    { ...valid, endsAt: "2027-06-11T11:00:00+03:00" },
  ], catalogue), /end after it starts/);
});
