**A declined card no longer ends as "Paid" when the shop shows the cart again.**

### Fixed
- After a declined card, some shops go back to the cart, which shows the same total. GBrain took that page for the order and said "Paid". Now a page counts as the order only when the shop says so: thanks for the order, or that it is there or paid. A cart, a product or a list of earlier orders ends as **Not sure**.
- Once the shop said that the payment was refused, nothing GBrain sees later turns it into "Paid". The page and your agent hear that the shop refused the payment.
- An order that the shop saved without getting the money, with "Paid $0.00" or "Balance $20.00" on its page, no longer ends as "Paid".
- What a paid order's page says beside the payment no longer counts as a refusal or an open payment, such as "at no extra charge", "we do not accept returns" or "check your spam folder". A form that asks to check the card once GBrain has emptied it isn't one either.
- GBrain knows these words in ten languages. In any other language, or when an order page doesn't thank you, a payment that went through now ends as **Not sure** too. [How a payment can end](docs/guides/card-payments.md#how-it-can-end).
- The guide says that on the default database agents ask for a purchase over MCP, because the terminal commands for it don't run beside the server.

Reported by @DaCal90.

<!-- behavior-change: card_payments_shop_says_paid -->
