**After a card payment you read what the shop said, and GBrain no longer claims that it is paid.**

### Changed
- When the shop confirms the order, the purchase ends as **Order confirmed** instead of "Paid". The shop's own sentence and its order number stand beside it, for you and for your agent (`shop_says` and `order_number` in `purchase_status`, whose status is now `confirmed`). That is the shop's word: only its email or your bank proves that the money was taken. [How a payment can end](docs/guides/card-payments.md#how-it-can-end).
- When a page thanks you and also says something about the payment that GBrain can't place, it ends as **Not sure**.

### Fixed
- After a refusal or any other error at the checkout, the page of an earlier order no longer counts as this one. GBrain looks only in the tab in which it paid.
- "Order failed", "Due: $20.00", "Received: $0.00" and "insufficient funds" in ten languages no longer pass as an order.
- "Returns are not accepted on this order" is no longer taken for a refused payment.

Reported by @DaCal90.

<!-- behavior-change: card_payments_shop_confirmed -->
