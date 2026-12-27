# Pay with a card

Your agent finds something and gets the checkout ready. You get a link, look at the shop and the total on your phone, and say yes with Face ID. GBrain then fills the card into the shop's page itself. The agent only ever learns "card ending 1234".

**It works only while the computer with your Aside browser is on and Aside is open.** Nothing changes until you save a card, and one switch stops it all.

**Say to your agent:** *"Buy the white paper lamp and send me the link to approve it."* (it gets the checkout ready, then runs `gbrain request-purchase`)

**Say to your agent:** *"Did the lamp go through?"* (runs `gbrain purchase-status`)

**Never give your agent a card number, a 3-digit code or a photo of a card.** It never needs one.

## What you need

- A GBrain that runs `gbrain serve --http` at an `https` address your phone can open.
- A phone with passkeys that can also encrypt with them (WebAuthn PRF), such as a current iPhone with Safari.
- The [Aside](https://aside.com) browser on a computer that is on, with its MCP server reachable from GBrain.
- A shop whose card form is made by Stripe or Shopify. GBrain fills no other form.
- A card with a low limit of its own, or a virtual card. Not your main card.

## Set it up

You do this once, on the **Credentials** page of the dashboard, on the phone you want to say yes with.

1. Under **Card payments**, choose **Add a card**. Type the number and expiry date, then **Save with a passkey** and confirm with Face ID. The 3-digit code is not asked for and never kept.
2. Choose **Set up the browser**. Enter the address of Aside's MCP server, and its token if it has one. The token goes into the [credential vault](credential-vault.md).

The card's own limit is what protects you if something goes wrong. [Here is why](#what-it-cant-stop).

To stop card payments later, set the **Card payments** switch on the same page to **Off**. It works at once.

## Pay for something

1. The agent puts the item in the cart in Aside, fills in the address and shipping, and calls `request_purchase` with the checkout's address, the item, the full total and the text on the button that pays. It sends you the link it gets back.
2. You open the link. GBrain loads the checkout itself and shows you the shop, the total and a picture of the page. If the total isn't the one the agent named, it stops there.
3. You type the 3-digit code (American Express: the 4 digits on the front) and choose **Pay**. Face ID confirms it.
4. GBrain loads the checkout again. If the shop, total, cart, address or card form is any different, it stops and fills in nothing. Otherwise it fills in the card, presses the button once and empties the fields.

A yes is good for one payment, at that shop, for that total, for ten minutes. It gives no permission for the next one.

**The link has to open in Safari or Chrome.** The browser inside a chat app often has no passkeys; the page then offers to open itself in Safari.

## How it can end

| Result | What it means | What to do |
|---|---|---|
| **Paid** | The shop shows the order with this total | Nothing. Your bank statement has the last word |
| **Not paid** | GBrain stopped before pressing the button, or was stopped itself, and says why | Ask again if you still want it |
| **Your bank is asking** | The shop opened another window after the button | Finish it in Aside on the computer, then choose **Look for the order again** |
| **Not sure** | The button was pressed, but no order page came | Look for an order email or in the bank's app **before** you ask again |

GBrain never presses the button a second time, whatever happens. If the checkout disappears before it presses, that also ends as **Not sure**, because a shop can send an order off by itself. A declined card usually ends as **Not sure**, because only the shop knows that it was declined.

Every attempt leaves a receipt on the Credentials page, also one that failed. To stop everything, set the **Card payments** switch there to **Off**; a request that is already waiting then can't be paid either.

## Where the card is

- **On your phone,** while you type it and while you say yes.
- **On the computer that runs GBrain,** encrypted, in `~/.gbrain/payments/card.json`. The key comes from your passkey each time and is saved nowhere. GBrain, an agent or a copy of the disk can't open it. If you lose the passkey, add the card again.
- **On the way to Aside,** encrypted for that one purchase. GBrain passes it on and can't read it.
- **In the shop's card form,** for a few seconds. The fields show dots, so a screenshot or an agent that reads the page then doesn't get the number.

## What it can't stop

- **A program that controls your Aside browser** can read the form in the seconds while it is filled in. The shop's own page can't: GBrain types only into a frame that belongs to Stripe or Shopify, and checks that again in the moment it types.
- **Someone who controls the computer that runs GBrain** can change the page on which you type the card or say yes.
- **A shop can charge something else** than it shows. GBrain checks what the page says, not what the shop sends to the bank.
- **The agent describes the item.** Look at the picture of the checkout, not only at the description.

So the real protection is the card's own limit. Use a card where losing the whole limit would be annoying and no worse, not your main card.

## For agents

- `request_purchase` needs the `write` scope and returns `approve_url`. Send that link to the owner as it is. It never takes a card, a code or a yes.
- The checkout has to open ready to pay at that address, in the same Aside browser.
- The page has to name its currency clearly. A bare `$` counts only as US dollars. Pesos and other dollars need their code or a sign such as `MX$`. Yen and yuan need `JPY`, `CNY` or a sign such as `CN¥`, because both use `¥`.
- `purchase_status` shows only what your own connection asked for. Whoever has `approve_url` can see that purchase and say no to it, so send it only to the owner. The pictures only show in the browser in which the card was saved. After `unknown` or `bank`, never ask for the same thing again before the owner has checked.
- `payments_not_ready` means that something above is missing or switched off. Only the owner can change it.

## Turn it off or remove it

Switch **Card payments** off, or choose **Remove card**. To delete everything, receipts too, delete `~/.gbrain/payments` on the computer that runs GBrain. The passkey itself is in your phone's passwords app.
