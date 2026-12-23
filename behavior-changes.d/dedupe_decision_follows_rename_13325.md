---
kind: fix
---
Your duplicate decisions now follow a page when it is renamed. Before, two people you had marked as different could be merged or linked again after one of their pages got a new name, and a page you had confirmed as the same person could drop out of its group. A new page that takes the freed name no longer gets the old decision. The same goes for contacts from Google Contacts and Apple Contacts, also when the contact itself is renamed in the address book from now on. Decisions made earlier count again without any action. Pages that were already merged or linked again are not separated for you: gbrain dedupe sample --class C7 --since 90d lists the pages merged automatically, --class C2 the ones linked, each with the gbrain dedupe reject command that takes it back.
