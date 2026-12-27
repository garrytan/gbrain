---
kind: fix
---
When a page is deleted for good, or gives its slug to another page, the facts that came from it keep the readers they had. A fact from a page that not everyone may read gets the label private, and the owner still reads it with gbrain recall. A private fact whose source page is no longer there is read by the owner only, also when a token has the private-facts permission. To share such a fact, save it again with gbrain remember --visibility world. Deleting a page now needs a database login that can read and change every fact that came from it; otherwise it stops with facts_left_behind and changes nothing. Forgetting or purging such a fact covers every copy of the same claim about the same subject, private and shared; a purge's dry run lists them first.
