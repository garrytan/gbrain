**A card payment at a shop that stays on the same page now ends as "Paid", and when it isn't sure, you read what the shop says.**

### Changed
- Many shops stay at the checkout's address after a payment. GBrain now sees it there too: the card form is gone, the page says thanks in words that weren't there before, and it shows the total. It knows about twenty languages.
- A page that names a refusal never counts as paid, also when it has an address of its own.
- After **Not sure**, your page shows what the shop's page says, such as "Your card was declined". Only the browser in which you saved the card shows it, and your agent never gets it. [How a payment can end](docs/guides/card-payments.md#how-it-can-end).

### Fixed
- The page asks you to check more totals that can be read in two ways, such as "99," with "19 €" on the next line, and no longer asks about "Total $20, 12 items".

<!-- behavior-change: card_payments_same_page -->
