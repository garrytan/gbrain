---
kind: fix
---
gbrain publish with --password and no --title now titles the page "Document" instead of using the page's first heading, because the title is readable without the password. A title passed with --title is used as before and stays readable. A password-protected page you already shared still shows its first heading as the title; publish it again to replace it.
