---
kind: fix
---
A page whose text or timeline starts with an indented code block or list now keeps that indentation when gbrain saves or imports it; before, the first line lost it. Pages saved without it stay as they are and aren't read as edited. A page takes the indentation from its file the next time that file is edited, or when you run gbrain sync --full.
