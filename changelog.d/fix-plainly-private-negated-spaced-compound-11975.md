**A negated privacy label reads as negated whether its compound is joined or spaced ("not trade secret" like "not tradesecret").**

### Fixed
- **`plainlyPrivate` and spaced compounds after a negation** — The privacy-label matcher accepts a compound private term joined or spaced ("tradesecret", "trade secret", "mental health"), but its negation guard skipped only intensifiers between the negation and the noun, so "not trade secret" and "not mental health" read as plainly private while "not tradesecret" and "not mentalhealth" did not, and `privacy_label_ignored` warned on the spaced ones. The guard now also skips one prefix that a compound accepts joined; the same terms without a negation, and a positive term later in the label, still read as private. (#11975)
