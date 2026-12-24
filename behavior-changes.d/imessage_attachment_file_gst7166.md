---
kind: default
---
GBrain Helper can now hand over the file of an iMessage attachment (photo, video, voice message, PDF or any other type), not only the text of images and PDFs. This starts when you update the helper with apple/helper/scripts/install.sh, and only for tokens you already allowed with gbrain-apple-helper attachments-setup, including the one other machine you named. Such a token could read only an attachment's text before. If you don't want that, run gbrain-apple-helper attachments-setup --off, which stops text and files from the next request on.
