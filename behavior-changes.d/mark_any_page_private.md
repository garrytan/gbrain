---
kind: fix
---
gbrain repair visibility --source <id> --slug <page> now makes any page private: also one whose file has no header (it gets one with that line in front, and the text stays byte for byte), one stored in pieces, and one with a faulty facts table, which it held or refused before. It changes only the label, on the page and in its file together. If an earlier preview listed pages as held for one of these reasons, preview them again.
