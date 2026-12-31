**A move to the opt-in Rust engine gets to its end while agents go on saving, and what the engine commits has your name.**

### Fixed
- `gbrain engine move` no longer stops at the end because something came in while it copied that the Rust engine has no place for, such as a proposal that an agent's edit of your page leaves. The old brain keeps it, and the end names it. All that waits for your decision is also in `~/.gbrain/moved-over/waiting.md`, with the text a page had before the edit, for you alone. A purge of takes or history that comes in meanwhile still stops it.
- In a Git folder of your own where gbrain commits nothing by itself, pages that it saved or deleted during the move don't stop it any more. The Rust engine commits them. A file that you changed, staged or deleted yourself still does, and is named.
- Repositories whose branches are in a reftable can be moved and used on the Rust engine. Git 2.45 or newer is needed, and the move says so at the start if it's older.
- What you turned on or off last holds after each move, both ways, also after `gbrain engine back --discard`: the saving of chats, which Google services are read, and whether codes and passwords stay out of mail. After a full `back` that goes too for sources you archived, restored, federated or unfederated. A source you archived on the Rust engine keeps its pages in the old brain, and one you restored there is no longer deleted at the end of the 72 hours it had.
- `gbrain engine back` that was killed while it saved gets to its end at the next try. It could stop there once more with "The accepted page no longer exists".

### Changed
- The Rust engine's commits have the name and address that Git has for you in that repository, as the other engines' commits do. They said `gbrain` before. What only members saved keeps their names. Who saved what is still in the message of each commit.

<!-- behavior-change: rust_commits_have_owner_name -->
