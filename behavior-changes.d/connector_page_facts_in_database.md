---
kind: default
---
gbrain no longer adds facts to a page that a connector writes (Google, GitHub, meetings, Slack, iMessage, Apple Contacts, published works). A fact about such a page is kept in the database only, and remember says so in its reply. recall, forget and replacing a fact work as before. A copy of the files alone does not contain these facts, so keep a database backup. A Facts table that such a page already has stays and is still read.
