/**
 * Turns order quantities into a concrete list of FedEx flat-rate boxes and
 * their cost. SERVER-AUTHORITATIVE twin of `lib/core/utils/box_planner.dart`.
 *
 * ## The mirror contract
 *
 * The client shows the buyer a shipping figure; this side decides what is
 * actually charged. The two MUST agree, so both are driven by one shared
 * fixture — `test/fixtures/box_plan_vectors.json` at the repo root — read by
 * `test/box_planner_test.dart` and by `functions/test/boxPlanner.test.js`. A
 * behavioural drift between the two fails a vector on one side rather than
 * surfacing as a penny mismatch between quote and charge in production.
 *
 * Same arrangement as the consumers' other mirrored helpers, and
 * `delivery_fee.dart` ↔ `computeDeliveryCents`, but with the shared-vector
 * guard those two don't have.
 *
 * ## Rules baked in here (see the Dart twin for the long form)
 *
 *  - Money is integer CENTS. Float addition isn't associative, so doubles
 *    could put the quote and the charge a cent apart.
 *  - Capacity is capped by WEIGHT. FedEx weighs packages in its network and
 *    re-rates an over-limit box at full list Express rates, so a declared
 *    capacity is never trusted past the 50 lb ceiling.
 *  - Planning is ALL-OR-NOTHING per destination. A partially planned
 *    destination would be charged flat-rate shipping twice.
 *  - Different products share a box only when both presets say they can
 *    (`canShareBox`), and only up to SHARED_BOX_FILL_PERCENT.
 *
 * Pure module: no Firestore, no network, no `admin` import — that's what makes
 * it runnable under `node --test` with no credentials.
 */

"use strict";

/** Per-box weight ceiling for One Rate boxes, in pounds. */
const FEDEX_BOX_WEIGHT_LIMIT_LBS = 50.0;

/** Most boxes one destination's plan may contain before we ask for a manual quote. */
const MAX_BOXES_PER_PLAN = 20;

/**
 * How full a box may be planned when different products share it, in percent.
 *
 * THE safety margin for shared boxes, and the one place it is set (with
 * `kSharedBoxFillPercent` in the Dart twin; shared vectors sit on both sides
 * of it, so the two can't drift apart).
 *
 * Why it isn't 100: units-per-box counts a box packed the best way for THAT
 * piece. Each FedEx box folds into two shapes, and two products in one box
 * have to agree on a shape, so either may lose some of its room. Worked out in
 * layers from FedEx's inside measurements, the worst mix of everyday flat
 * pieces up to 8.5 x 11 in stops fitting at 78% by this count.
 *
 * Too low costs a customer a few dollars now and then. Too high costs the shop
 * a second box nobody paid for. When in doubt, lower it.
 */
const SHARED_BOX_FILL_PERCENT = 75;

/**
 * A full box, in the whole parts its room is counted in. Whole numbers, each
 * rounded up, so the order the lines come in can't tip a box over the limit.
 */
const FULL_BOX = 1000000;

/**
 * Most products in one destination that are looked at for sharing. Every
 * grouping of them is tried, so the work grows fast. Any past this keep their
 * own boxes, which is never too few.
 */
const MAX_PRODUCTS_SHARING = 10;

/** Box sizes, smallest first. Order is load-bearing for the tie-break. */
const BOX_SIZES = ["xsmall", "small", "medium", "large"];

/** `packagingType` enum values the FedEx Rate/Ship APIs expect. */
const API_PACKAGING_TYPE = {
  xsmall: "FEDEX_EXTRA_SMALL_BOX",
  small: "FEDEX_SMALL_BOX",
  medium: "FEDEX_MEDIUM_BOX",
  large: "FEDEX_LARGE_BOX",
};

/** Capacity field name on a preset doc, per size. */
const CAPACITY_FIELD = {
  xsmall: "unitsPerXSmallBox",
  small: "unitsPerSmallBox",
  medium: "unitsPerMediumBox",
  large: "unitsPerLargeBox",
};

/**
 * Blocker vocabulary. Must stay identical to Dart's `BoxPlanBlocker` names —
 * the shared vectors assert on these strings — and the array order defines the
 * deterministic sort used when several blockers apply.
 */
const BLOCKERS = [
  "missingPreset",
  "unknownPreset",
  "ownPackagingOnly",
  "incompletePreset",
  "unitTooHeavy",
  "noPricedBox",
  "exceedsBoxCap",
  "invalidQuantity",
];

/**
 * Declared capacity for one size, treating 0/negative/absent as unset.
 * A 0 is indistinguishable in meaning from a blank field and would divide by
 * zero downstream.
 * @param {object} preset packaging preset doc
 * @param {string} size one of BOX_SIZES
 * @return {?number} positive capacity or null
 */
function declaredCapacity(preset, size) {
  const raw = preset[CAPACITY_FIELD[size]];
  const n = typeof raw === "number" ? Math.trunc(raw) : null;
  return n !== null && n > 0 ? n : null;
}

/**
 * Weight of a single unit in pounds, from the per-thousand figure.
 * @param {object} preset packaging preset doc
 * @return {?number} positive per-unit weight or null
 */
function unitWeightLbs(preset) {
  const perThousand = preset && preset.weightLbsPerThousand;
  if (typeof perThousand !== "number" || perThousand <= 0) return null;
  return perThousand / 1000.0;
}

/**
 * Whether a preset carries enough data to plan flat-rate boxes. Mirrors
 * `PackagingPresetModel.canPlanOneRate`.
 * @param {object} preset packaging preset doc
 * @return {boolean} true when planable
 */
function canPlanOneRate(preset) {
  if (!preset || preset.ownPackagingOnly === true) return false;
  if (unitWeightLbs(preset) === null) return false;
  return BOX_SIZES.some((s) => declaredCapacity(preset, s) !== null);
}

/**
 * The usable prices in a size -> cents map. Zero, negative and non-numeric
 * entries are dropped: a missing price means "don't use this box", and must
 * never read as free.
 * @param {*} raw size -> cents
 * @return {object} size -> positive cents (missing sizes omitted)
 */
function readCents(raw) {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const size of BOX_SIZES) {
    const v = raw[size];
    if (typeof v === "number" && v > 0) out[size] = Math.trunc(v);
  }
  return out;
}

/**
 * Reads the cents-per-size table from a `config/shipping` document.
 *
 * FedEx reprices on a known date, so the document can hold the coming prices
 * beside today's: `nextOneRateCents: {startsAtMs, cents}`. They take over on
 * their own from that instant. The start is an instant, not a date, so every
 * reader switches together whatever its time zone; the editor is what turns
 * "January 18" into midnight at the shop.
 *
 * Size by size: one the change leaves out keeps today's price, so a half
 * filled-in change can't switch a box off.
 *
 * @param {object} config shipping config doc (or null)
 * @param {number} [nowMs] the instant to price at; now when omitted
 * @return {object} size -> positive cents (missing sizes omitted)
 */
function priceTableFromConfig(config, nowMs = Date.now()) {
  const today = readCents(config && config.oneRateCents);
  const next = config && config.nextOneRateCents;
  if (!next || typeof next !== "object" ||
      typeof next.startsAtMs !== "number" ||
      !Number.isFinite(next.startsAtMs) || nowMs < next.startsAtMs) {
    return today;
  }
  return {...today, ...readCents(next.cents)};
}

/** @param {number} a numerator @param {number} b divisor @return {number} ceil */
function ceilDiv(a, b) {
  return Math.floor((a + b - 1) / b);
}

/** @param {number} v value @return {number} v rounded to one decimal */
function round1(v) {
  return Math.round(v * 10) / 10;
}

/**
 * Cheapest box mix covering `quantity`.
 *
 * Covering problem, not exact change: one bigger box may legitimately beat
 * several small ones. Exhaustive over a tiny space (≤4 sizes, ≤MAX boxes), so
 * it is optimal where a greedy cost-per-unit pass is not — greedy picks 2
 * medium over 1 large for 5,000 cards whenever the large box is the cheaper
 * cover. Ties: fewer boxes, then larger boxes, keeping the result deterministic
 * and matchable by the Dart twin.
 *
 * @param {number} quantity units to cover
 * @param {string[]} sizes candidate sizes, smallest first
 * @param {object} caps size -> effective capacity
 * @param {object} costs size -> cents
 * @param {number} maxBoxes ceiling on total boxes
 * @return {?object} size -> count, or null when uncoverable within maxBoxes
 */
function cheapestCombination(quantity, sizes, caps, costs, maxBoxes) {
  let best = null;
  let bestCost = 0;
  let bestBoxes = 0;
  let bestLargeWeight = 0;

  const descending = [...sizes].reverse();

  const consider = (counts) => {
    let capacity = 0;
    let cost = 0;
    let boxes = 0;
    let largeWeight = 0;
    for (const size of Object.keys(counts)) {
      const n = counts[size];
      capacity += caps[size] * n;
      cost += costs[size] * n;
      boxes += n;
      largeWeight += BOX_SIZES.indexOf(size) * n;
    }
    if (capacity < quantity || boxes === 0 || boxes > maxBoxes) return;

    const better = best === null ||
      cost < bestCost ||
      (cost === bestCost && boxes < bestBoxes) ||
      (cost === bestCost && boxes === bestBoxes &&
        largeWeight > bestLargeWeight);
    if (better) {
      best = {...counts};
      bestCost = cost;
      bestBoxes = boxes;
      bestLargeWeight = largeWeight;
    }
  };

  const recurse = (depth, counts, used) => {
    if (depth === descending.length - 1) {
      const size = descending[depth];
      let covered = 0;
      for (const s of Object.keys(counts)) covered += caps[s] * counts[s];
      const shortfall = quantity - covered;
      const n = shortfall <= 0 ? 0 : ceilDiv(shortfall, caps[size]);
      if (used + n > maxBoxes) return;
      consider({...counts, [size]: n});
      // One extra of the smallest size can win when it's unusually cheap
      // per unit relative to the bigger boxes.
      if (used + n + 1 <= maxBoxes) consider({...counts, [size]: n + 1});
      return;
    }
    const size = descending[depth];
    const maxOfThis = ceilDiv(quantity, caps[size]);
    for (let n = 0; n <= maxOfThis && used + n <= maxBoxes; n++) {
      recurse(depth + 1, {...counts, [size]: n}, used + n);
    }
  };

  if (descending.length === 1) {
    const size = descending[0];
    const n = ceilDiv(quantity, caps[size]);
    if (n > maxBoxes) return null;
    consider({[size]: n});
  } else {
    recurse(0, {}, 0);
  }
  return best;
}

/**
 * Plans one line's boxes.
 * @param {object} preset packaging preset doc
 * @param {number} quantity units on the line
 * @param {string} label product name for pack slips
 * @param {object} prices size -> cents
 * @param {number} maxBoxes ceiling on total boxes
 * @return {object} {boxes, blocker, caps}; caps is size -> units that go in one
 *   box, for the priced sizes this piece can use
 */
function planLine(preset, quantity, label, prices, maxBoxes) {
  const unitWeight = unitWeightLbs(preset);
  if (unitWeight === null) return {boxes: [], blocker: "incompletePreset"};

  const byWeight = Math.floor(FEDEX_BOX_WEIGHT_LIMIT_LBS / unitWeight);
  if (byWeight < 1) return {boxes: [], blocker: "unitTooHeavy"};

  const caps = {};
  const costs = {};
  for (const size of BOX_SIZES) {
    const declared = declaredCapacity(preset, size);
    const price = prices[size];
    if (declared === null || !price || price <= 0) continue;
    const effective = Math.min(declared, byWeight);
    if (effective < 1) continue;
    caps[size] = effective;
    costs[size] = Math.trunc(price);
  }
  const sizes = BOX_SIZES.filter((s) => caps[s] !== undefined);
  if (sizes.length === 0) return {boxes: [], blocker: "noPricedBox"};

  const maxCap = Math.max(...sizes.map((s) => caps[s]));
  if (ceilDiv(quantity, maxCap) > maxBoxes) {
    return {boxes: [], blocker: "exceedsBoxCap"};
  }

  const best = cheapestCombination(quantity, sizes, caps, costs, maxBoxes);
  if (best === null) return {boxes: [], blocker: "exceedsBoxCap"};

  const boxes = [];
  let remaining = quantity;
  for (const size of [...sizes].reverse()) {
    const n = best[size] || 0;
    for (let i = 0; i < n; i++) {
      if (remaining <= 0) break;
      const units = Math.min(remaining, caps[size]);
      remaining -= units;
      boxes.push({
        size,
        packagingType: API_PACKAGING_TYPE[size],
        units,
        weightLbs: round1(units * unitWeight),
        priceCents: costs[size],
        lineLabel: label || "",
      });
    }
  }
  // Defensive: search says it covers, so leftovers mean the two disagree.
  if (remaining > 0) return {boxes: [], blocker: "exceedsBoxCap"};
  return {boxes, blocker: null, caps};
}

/**
 * What a pooled box is called on the pack slip. One product keeps its own
 * name; several products sharing a preset name the first and count the rest,
 * so the slip reads "Business Card +2 more" rather than a truncated name.
 *
 * @param {Array<string>} labels distinct labels, first-appearance order
 * @return {string}
 */
function poolLabel(labels) {
  if (labels.length === 0) return "";
  if (labels.length === 1) return labels[0];
  return `${labels[0]} +${labels.length - 1} more`;
}

/**
 * The cheapest single box that takes the last units of every one of `pools`,
 * or null when none does.
 *
 * A size counts only when EVERY product can go in it and together they fill no
 * more than SHARED_BOX_FILL_PERCENT of it. What each one fills is its units
 * over its units-per-box, and `caps` already holds that to the 50 lb limit, so
 * the margin is kept on weight as well as on room.
 *
 * @param {Array<object>} pools two or more products, already planned alone
 * @param {object} prices size -> cents
 * @return {?object} the box, or null
 */
function sharedBox(pools, prices) {
  const unitsOf = (pool) => pool.boxes.at(-1).units;

  let best = null;
  for (const size of BOX_SIZES) {
    if (pools.some((pool) => pool.caps[size] === undefined)) continue;
    const filled = pools.reduce(
        (sum, pool) => sum + ceilDiv(unitsOf(pool) * FULL_BOX, pool.caps[size]), 0);
    if (filled * 100 > SHARED_BOX_FILL_PERCENT * FULL_BOX) continue;

    // At the same price, the bigger box.
    const priceCents = Math.trunc(prices[size]);
    if (best === null || priceCents <= best.priceCents) best = {size, priceCents};
  }
  if (best === null) return null;

  return {
    size: best.size,
    packagingType: API_PACKAGING_TYPE[best.size],
    units: pools.reduce((sum, pool) => sum + unitsOf(pool), 0),
    weightLbs: round1(pools.reduce(
        (sum, pool) => sum + unitsOf(pool) * unitWeightLbs(pool.preset), 0)),
    priceCents: best.priceCents,
    // Semicolons, because product names have commas in them.
    lineLabel: pools
        .map((pool) => `${unitsOf(pool)} ${poolLabel(pool.labels) || "pieces"}`)
        .join("; "),
  };
}

/**
 * Puts different products in one box where that is cheaper and they really fit.
 *
 * Each product arrives already planned alone, its boxes filled to the top
 * except the last. The last is the only one with room in it, so it's the only
 * one a product brings here. Every way of putting those together is tried and
 * the cheapest kept, so an order never costs more than it would with nothing
 * shared. Ties: fewer boxes, then the products that come first in the cart.
 *
 * @param {Array<object>} pools {preset, labels, boxes, caps} per product, in
 *   cart order
 * @param {object} prices size -> cents
 * @return {Array<object>} every box to ship, a shared one where the first
 *   product in it comes
 */
function shareBoxes(pools, prices) {
  const sharing = pools
      .filter((pool) => pool.preset.canShareBox === true)
      .slice(0, MAX_PRODUCTS_SHARING);

  // A group of products is a number with one bit for each of them.
  const all = (1 << sharing.length) - 1;
  const membersOf = (group) => sharing.filter((_, i) => group & (1 << i));

  // The box for each group: its own last one for a product alone.
  const boxFor = [null];
  for (let group = 1; group <= all; group++) {
    const members = membersOf(group);
    boxFor.push(members.length === 1 ?
      members[0].boxes.at(-1) : sharedBox(members, prices));
  }

  // The cheapest way to box each set of products, worked up from the smaller
  // sets: put its first product in a box, in any company, and the rest are a
  // smaller set.
  const best = [{cents: 0, count: 0, group: 0}];
  for (let set = 1; set <= all; set++) {
    const first = set & -set;
    let pick = null;
    for (let group = first; group <= set; group++) {
      if ((group & set) !== group || !(group & first)) continue;
      if (boxFor[group] === null) continue;
      const rest = best[set - group];
      const cents = boxFor[group].priceCents + rest.cents;
      const count = 1 + rest.count;
      if (pick === null || cents < pick.cents ||
          (cents === pick.cents && count < pick.count)) {
        pick = {cents, count, group};
      }
    }
    best.push(pick);
  }

  // Product -> the box its last units go in, or null when they're in an
  // earlier product's box.
  const lastBox = new Map(pools.map((pool) => [pool, pool.boxes.at(-1)]));
  for (let set = all; set > 0; set -= best[set].group) {
    const {group} = best[set];
    membersOf(group).forEach(
        (pool, i) => lastBox.set(pool, i === 0 ? boxFor[group] : null));
  }

  return pools.flatMap((pool) =>
    [...pool.boxes.slice(0, -1), lastBox.get(pool)].filter((box) => box !== null));
}

/**
 * Plans the boxes for ONE destination.
 *
 * LINES SHARING A PACKAGING PRESET ARE POOLED. Cart lines are how an order is
 * priced, not how it is packed. Six people's business cards arrive as six
 * lines of 250; planning each alone bought six small boxes for 1,500 cards
 * that fit in one. Same preset means the same units-per-box and unit weight,
 * so summing the quantities and planning once is EXACT — a single-preset
 * destination behaves exactly as it did before.
 *
 * DIFFERENT PRESETS SHARE A BOX ONLY WHEN BOTH SAY THEY CAN. Units-per-box tells
 * how much of a box each line takes: 250 of a piece that goes 1,000 to a box is
 * a quarter of it. Those shares add up for flat pieces that stack in layers,
 * and for little else, which the numbers can't tell us. So a person marks the
 * preset (`canShareBox`), and a product whose preset isn't marked keeps its own
 * boxes. See `shareBoxes`.
 *
 * @param {object} args planner input
 * @param {Array<{presetId: ?string, quantity: number, label: ?string}>}
 *   args.lines lines to pack
 * @param {object} args.presetsById presetId -> packaging preset doc
 * @param {object} args.prices size -> cents
 * @param {number} [args.maxBoxes] ceiling on total boxes
 * @return {object} {boxes, blockers, totalCents, boxCount, canShipFlatRate}
 */
function planBoxes({lines, presetsById, prices, maxBoxes}) {
  const cap = typeof maxBoxes === "number" ? maxBoxes : MAX_BOXES_PER_PLAN;
  const result = (boxes, blockerSet) => {
    const blockers = BLOCKERS.filter((b) => blockerSet.has(b));
    const finalBoxes = blockers.length > 0 ? [] : boxes;
    return {
      boxes: finalBoxes,
      blockers,
      totalCents: finalBoxes.reduce((s, b) => s + b.priceCents, 0),
      boxCount: finalBoxes.length,
      canShipFlatRate: blockers.length === 0 && finalBoxes.length > 0,
    };
  };

  if (!Array.isArray(lines) || lines.length === 0) {
    return result([], new Set());
  }

  const blockers = new Set();

  // presetId -> {preset, quantity, labels, boxes, caps}. A Map preserves
  // insertion order, matching Dart's LinkedHashMap, so both sides emit boxes
  // in the same order for the same cart.
  const pools = new Map();

  for (const line of lines) {
    const quantity = typeof line.quantity === "number" ?
      Math.trunc(line.quantity) : 0;
    if (quantity <= 0) {
      blockers.add("invalidQuantity");
      continue;
    }
    const presetId = typeof line.presetId === "string" ?
      line.presetId.trim() : "";
    if (presetId === "") {
      blockers.add("missingPreset");
      continue;
    }
    const preset = presetsById ? presetsById[presetId] : null;
    if (!preset) {
      blockers.add("unknownPreset");
      continue;
    }
    if (preset.ownPackagingOnly === true) {
      blockers.add("ownPackagingOnly");
      continue;
    }
    if (!canPlanOneRate(preset)) {
      blockers.add("incompletePreset");
      continue;
    }

    if (!pools.has(presetId)) {
      pools.set(presetId, {preset, quantity: 0, labels: []});
    }
    const pool = pools.get(presetId);
    pool.quantity += quantity;
    const label = typeof line.label === "string" ? line.label.trim() : "";
    if (label !== "" && !pool.labels.includes(label)) pool.labels.push(label);
  }

  for (const pool of pools.values()) {
    const planned = planLine(
        pool.preset, pool.quantity, poolLabel(pool.labels), prices || {}, cap);
    if (planned.blocker !== null) blockers.add(planned.blocker);
    pool.boxes = planned.boxes;
    pool.caps = planned.caps;
  }
  if (blockers.size > 0) return result([], blockers);

  const boxes = shareBoxes([...pools.values()], prices || {});
  if (boxes.length > cap) blockers.add("exceedsBoxCap");
  return result(boxes, blockers);
}

module.exports = {
  planBoxes,
  priceTableFromConfig,
  canPlanOneRate,
  unitWeightLbs,
  BOX_SIZES,
  BLOCKERS,
  API_PACKAGING_TYPE,
  FEDEX_BOX_WEIGHT_LIMIT_LBS,
  MAX_BOXES_PER_PLAN,
  SHARED_BOX_FILL_PERCENT,
};
