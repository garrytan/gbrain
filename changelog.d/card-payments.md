**Your agent can ask to buy something, and you pay with one yes on your phone.**

### Added
- Save a card on the Credentials page. It is encrypted with a passkey on your phone, so neither GBrain nor an agent can read it. The 3-digit code is never kept; you type it with each yes.
- `request_purchase` (`gbrain request-purchase`) gives your agent a link to send you. It shows the shop, the total, who gets the card number and a picture of the checkout. After your yes, GBrain fills in the card in your Aside browser and presses the button once. It works at any shop whose checkout takes a card number, apart from [a few kinds](docs/guides/card-payments.md#checkouts-that-dont-work).
- One yes pays once, for that shop and that total. If the total, the address or who gets the card changed, nothing is filled in.
- `purchase_status` (`gbrain purchase-status`) tells the agent how it ended. Every attempt leaves a receipt on the Credentials page, and one switch there turns card payments off.
- Nothing changes until you save a card. Use one with its own low limit or a virtual one: that limit is the real protection. It pays only while the computer with your Aside browser is on and Aside is open. [How it works and what it can't stop](docs/guides/card-payments.md).

<!-- behavior-change: card_payments_7304 -->
