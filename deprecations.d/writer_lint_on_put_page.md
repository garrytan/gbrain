---
surface: config-key
name: writer.lint_on_put_page
replacement: run gbrain lint directly
owner: garrytan
remove_after: 2027-01-12
---
writer.lint_on_put_page ran an optional legacy lint advisory after put_page and will be removed after 2027-01-12. Run gbrain lint directly when you want a lint pass, and clear the setting with gbrain config unset writer.lint_on_put_page.
