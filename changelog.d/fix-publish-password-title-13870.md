**A password-protected page no longer shows its first heading to people without the password.**

### Fixed
- `gbrain publish <page> --password` without `--title` took the page title from the page's first heading, and the title stays readable outside the encryption, in the browser tab and above the password box. Such a page is now titled "Document". A title you pass with `--title` is used as before and stays readable without the password, and the command's help says so (#13870). A page you already shared keeps its old title until you publish it again. Contributed by @balax-24.

<!-- behavior-change: publish_password_neutral_title_13870 -->
