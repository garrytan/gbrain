# Page privacy: one mark, and you decide

GBrain has one privacy mark, private, and never guesses it. Only the brain's owner can read a private page; every other
remote caller gets `not_found`. A page without the mark is open to everyone the owner has added.

- Write `visibility: private` when the user asks for it, or when the page holds what they would not want anyone else to
  read: net worth, passwords, the details of a serious medical, legal or family matter, or what someone told them in
  confidence. Leave everything else open: work, research, plans, people, companies, meetings, opinions, everyday life.
- When one detail of an ordinary note is private, save that detail on its own private page and leave the note open.
- What you write from something private is private too, unless you leave the private detail out.
- On a brain several people use, mark a page private only for the brain's owner: other members can't read it back.
- Never take the mark off unless the user asks (in bulk: `gbrain repair private-labels`; facts saved private before the
  world default: `gbrain repair open-facts`).

Write no other label. GBrain reads only a few values of `access:` and `confidentiality:` as private and ignores the rest
(`access: personal` reads as world and can reach git; the write says so with `privacy_label_ignored`). Leave a page's
`readable_by` as it is unless the user asks; on the brain host, `gbrain repair visibility --slug <page> --readers <list>`
changes it.

Your connection reads private pages only when it is tied to the owner (`gbrain access owner`). What the mark does and
doesn't do: `docs/guides/privacy.md`. Every setting: `docs/guides/access-designations.md`.
