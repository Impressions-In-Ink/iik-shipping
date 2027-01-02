# iik-shipping

Shipping price computation: FedEx One Rate box planning and per-destination
order quotes.

**This package exists for one reason.** The shipping amount has to appear in two
places — the customer's card charge, and the invoice that becomes the accounting
system's revenue record. Those two figures are produced by two separately
deployed backends. If each had its own copy of the math they could drift, and
the failure mode is a silent mismatch between what was charged and what was
recorded, found weeks later at reconciliation across many orders.

One implementation, imported by both, makes that class of bug impossible rather
than merely detectable.

## Who uses it

| Consumer | What it does with this |
|---|---|
| Storefront backend | prices the delivery term folded into a card charge |
| Order-submission backend | prices the invoice's delivery line — which *is* the charged total for tax-nexus orders, and the revenue record for all orders |

A third mirror exists in Dart, because the buyer-facing checkout is Flutter and
can't consume npm. **That one is display-only** — if it drifts a buyer sees a
wrong preview, not a wrong charge — and it's guarded by the same fixtures.

## Install

Consumers depend on a **tag**, not a branch, so a deploy can never pick up
unreviewed changes:

```bash
npm install --save "git+https://github.com/Impressions-In-Ink/iik-shipping.git#v1.4.0"
```

```js
const {planBoxes, quoteShipping, priceTableFromConfig} = require("iik-shipping");
```

> Use the `git+https://` form, not the `github:` shorthand. npm resolves the
> shorthand to `git+ssh://`, which anonymous build environments (Cloud Build,
> CI) can't authenticate — the install fails there while working fine locally.

## The fixtures are the contract

`fixtures/box_plan_vectors.json` and `fixtures/shipping_quote_vectors.json` are
the behavioural spec. They're published with the package so consumers can assert
their own mirrors against them.

**Changing behaviour means changing a vector first.** That's not ceremony — a
vector is the only thing that will notice if a mirror and this implementation
stop agreeing.

## Making a change

1. Add or edit a vector in `fixtures/`.
2. Change `src/`, run `npm test` until it passes.
3. Update the Dart mirror and run its tests — its vector-equality test fails
   until the fixtures match.
4. Bump the version, commit, and tag:
   ```bash
   git tag v1.4.0 && git push --tags
   ```
5. Point **both** consumers at the new tag and redeploy each. Both must be
   updated together — that's the whole point. A logic fix reaching only one of
   them recreates the mismatch this package prevents.

## What's in here

- `src/boxPlanner.js` — turns a quantity plus a packaging preset into a concrete
  list of FedEx flat-rate boxes and a cost. Cheapest *cover* (one big box can
  beat several small ones), capacity capped by the 50 lb One Rate weight ceiling
  (FedEx re-rates an over-limit box at full list rates), integer cents
  throughout so no float can split the quote from the charge.
- `src/shippingQuote.js` — groups an order's lines by destination and prices each
  one. Destinations that can't be priced come back as explicit gaps with a
  reason, never as a silent fallback charge.

### Box sizes and prices

Four sizes: `xsmall`, `small`, `medium`, `large`. A size is used only when it
has **both** a price in `config/shipping.oneRateCents` and a capacity on the
packaging preset (`unitsPerXSmallBox`, `unitsPerSmallBox`, and so on), so
adding a size changes no quote until both are filled in.

FedEx reprices on a known date. Put the coming prices beside today's and they
take over on their own:

```js
{
  oneRateCents: {xsmall: 1340, small: 1955, medium: 2435, large: 3205},
  nextOneRateCents: {
    startsAtMs: 1800259200000, // an instant: midnight at the shop
    cents: {xsmall: 1460, small: 2130, medium: 2650, large: 3520},
  },
}
```

A size the change leaves out keeps today's price.

### Different products in one box

Lines on the same packaging preset are packed together. Lines on **different**
presets share a box only when every preset in it is marked `canShareBox: true`.
A preset without the mark keeps its own boxes, so no quote changes until
someone marks two.

1. Each product is planned on its own first. Its boxes are full except the
   last, and only that last one can be shared.
2. What a product takes of a box is its units over the preset's units-per-box
   for that size: 250 of a piece that goes 1,000 to a box takes a quarter of it.
   Where the 50 lb limit allows fewer units than there is room for, the smaller
   number counts.
3. Products go in one box when every one of them has a capacity for that size,
   and together they take no more than `SHARED_BOX_FILL_PERCENT` of it.
4. Every grouping is tried and the cheapest wins, so an order never costs more
   than it would with nothing shared.

The pack slip label of a shared box lists what's in it:
`250 Cards; 100 Postcards, 4 x 6 in`.

**`SHARED_BOX_FILL_PERCENT` (75) is the safety margin**, in one place here and
one in the Dart mirror. Units-per-box counts a box packed the best way for one
piece. Each FedEx box folds into two shapes, and products in one box have to
agree on a shape, so some of that room is lost. Worked out in layers, the worst
mix of everyday flat pieces up to 8.5 x 11 in stops fitting at 78%.

**Which presets to mark:** flat pieces that stack in layers, up to 8.5 x 11 in,
like cards, postcards, flyers and thin booklets. Leave it off for anything that
doesn't lie flat. Bigger sheets fit only one of the two box shapes, so mark one
only after packing it with other work.

Design rationale lives in the file headers; worth reading before changing either
module.

## Testing

```bash
npm test     # node --test, no credentials, no network
npm run lint
```

Pure modules by design: no database, no network, no cloud SDK. Callers load
packaging presets and the price table and pass them in. That's what keeps this
testable in isolation and keeps the consumers' own fee functions pure.
