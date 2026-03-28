---
name: qa-screenshot
version: 1.0.0
description: |
  Take screenshots of new features using the headless browser, upload them to
  GitHub via Chrome Safe Storage cookies, and append them to the active PR
  description without deleting existing content.
allowed-tools:
  - Bash
  - Read
  - Grep
  - Glob
  - AskUserQuestion
---

# qa-screenshot: Feature Screenshots → PR

Takes screenshots of the pages you specify using the gstack headless browser,
uploads them to GitHub using your real Chrome session cookies, and appends them
to the current PR description.

Use when asked to "take screenshots", "add screenshots to the PR", "qa screenshots",
or "screenshot the feature".

---

## Step 1: Ensure browse is ready

```bash
_ROOT=$(git rev-parse --show-toplevel 2>/dev/null)
B=""
[ -n "$_ROOT" ] && [ -x "$_ROOT/.claude/skills/gstack/browse/dist/browse" ] && B="$_ROOT/.claude/skills/gstack/browse/dist/browse"
[ -z "$B" ] && B=~/.claude/skills/gstack/browse/dist/browse
if [ -x "$B" ]; then
  echo "READY: $B"
else
  echo "NEEDS_SETUP"
fi
```

If `NEEDS_SETUP`: run `cd <skill-dir> && ./setup` where `<skill-dir>` is the gstack
skill directory (`.claude/skills/gstack`). If `bun` is not installed, install it first.

Also ensure the `.gstack/` directory exists in the project root (browse needs it for state):

```bash
mkdir -p "$_ROOT/.gstack"
```

Store the path to the browse binary in `$B` for all subsequent commands.

---

## Step 2: Identify the PR

```bash
PR_NUMBER=$(gh pr view --json number --jq '.number' 2>/dev/null)
BRANCH=$(git branch --show-current)
```

If no PR exists, output: "No PR found for branch `<branch>`. Run `/ship` first." and stop.

---

## Step 3: Determine what to screenshot

Use AskUserQuestion to ask the user which pages/features to screenshot. Or, if the user
already specified pages in their invocation, use those directly.

If no pages specified, infer from the branch diff:
- Look at changed view files (`git diff origin/main --name-only | grep views`)
- Map view files to routes
- Suggest the most likely pages

---

## Step 4: Determine the dev server port

```bash
PORT=${CONDUCTOR_PORT:-$(grep '^PORT=' .env 2>/dev/null | cut -d= -f2)}
PORT=${PORT:-3000}
```

Verify the server is running:

```bash
curl -s -o /dev/null -w "%{http_code}" "http://localhost:$PORT" 2>/dev/null
```

If the server isn't running, tell the user: "Dev server not running on port $PORT.
Please start it with `! PORT=$PORT bin/dev` and let me know when it's up."

---

## Step 5: Login via dev toolbar

Navigate to the dev server and login using the dev toolbar dropdown:

```bash
$B goto "http://localhost:$PORT"
$B snapshot -i   # find the user dropdown
```

The dev toolbar has a user dropdown. Select an appropriate user:
- For member-facing pages: select a member user (e.g. click the "Member" quick-role button)
- For admin pages: select an admin user (e.g. "Garry Tan")

After selecting a user, verify login by navigating to the target page and checking
for a 200 response (not a redirect to login).

---

## Step 6: Take screenshots

For each page to screenshot:

```bash
mkdir -p tmp/screenshots
$B goto "http://localhost:$PORT/<path>"
$B screenshot "tmp/screenshots/<descriptive-name>.png"
```

Use the Read tool on each PNG to verify it looks correct before proceeding.

**Naming convention:** `<feature>-<view>.png` (e.g. `action-groups-index.png`,
`action-groups-show.png`, `action-groups-admin.png`)

### Highlighting elements before screenshots

To draw attention to specific UI elements, inject an outline via CSS before taking the
screenshot. `outline` is ideal because it doesn't affect layout (unlike `border`).

```bash
# Highlight the element
$B js "
  const el = document.querySelector('#target-element');
  el.style.outline = '3px solid #E74C3C';
  el.style.outlineOffset = '2px';
"

# Take the screenshot
$B screenshot "tmp/screenshots/feature-highlighted.png"

# Clean up the outline
$B js "document.querySelector('#target-element').style.outline = ''"
```

**Tips:**
- Use a bold, contrasting color -- red works well (`#E74C3C` or `#B04A32`)
- `outlineOffset: '2px'` adds breathing room between the element and the highlight
- For multiple elements, loop:
  `$B js "document.querySelectorAll('.target').forEach(el => el.style.outline = '3px solid #E74C3C')"`
- Always remove the outline after the screenshot so subsequent captures are clean

---

## Step 7: Import Chrome cookies for GitHub

Import cookies from the user's Chrome browser to authenticate with GitHub:

```bash
$B cookie-import-browser chrome --domain github.com
```

### Troubleshooting Chrome profiles

The browse tool looks for cookies at `Chrome/Default/Cookies`. If the user uses
non-default Chrome profiles, the import will fail with "Chrome is not installed."

**Fix:** Find the correct profile and copy its cookies to the Default location:

```bash
# Find which profile has GitHub cookies
for p in $(ls ~/Library/Application\ Support/Google/Chrome/ | grep "Profile"); do
  count=$(sqlite3 ~/Library/Application\ Support/Google/Chrome/$p/Cookies \
    "SELECT COUNT(*) FROM cookies WHERE host_key LIKE '%github.com%'" 2>/dev/null || echo "0")
  [ "$count" != "0" ] && echo "$p: $count github cookies"
done

# Copy the best profile's cookies to Default
mkdir -p ~/Library/Application\ Support/Google/Chrome/Default
cp ~/Library/Application\ Support/Google/Chrome/<best-profile>/Cookies \
   ~/Library/Application\ Support/Google/Chrome/Default/Cookies
```

Then retry the import.

### Other browsers

If Chrome isn't available, try in order: `arc`, `brave`, `edge`, `comet`.

### Keychain permission

macOS will prompt for Keychain access to decrypt cookies. The user must click
"Allow" or "Always Allow" on the system dialog. If the dialog doesn't appear,
the user can run: `! security unlock-keychain ~/Library/Keychains/login.keychain-db`

---

## Step 8: Upload screenshots to GitHub

Navigate to the PR page:

```bash
$B goto "https://github.com/<owner>/<repo>/pull/$PR_NUMBER"
```

Verify you're logged in (page should show the comment box, not a login prompt).

For each screenshot, upload via GitHub's file input on the comment textarea:

```bash
# Find the comment box file input
$B js "document.querySelector('#fc-new_comment_field').id"

# Upload the image
$B upload "#fc-new_comment_field" "tmp/screenshots/<name>.png"

# Wait for GitHub to process and insert the markdown
sleep 3

# Extract the uploaded image URL from the textarea
$B js "document.querySelector('#new_comment_field').value"
# Returns: <img ... src="https://github.com/user-attachments/assets/..." />

# Clear the textarea for the next upload
$B js "document.querySelector('#new_comment_field').value = ''"
```

Save each image URL. The format returned is an HTML img tag — extract the `src` URL.

---

## Step 9: Append screenshots to PR description

**CRITICAL: Never delete existing PR body content.** Always append.

```bash
# Read existing PR body
EXISTING_BODY=$(gh pr view $PR_NUMBER --json body -q .body)

# Check if a Screenshots section already exists
# If it does, append new images to it
# If it doesn't, create a new ## Screenshots section
```

Build the new body by appending a `## Screenshots` section (or adding to the existing one):

```markdown
## Screenshots

### <Page Name 1>
![<descriptive-name>](<github-user-attachments-url>)

### <Page Name 2>
![<descriptive-name>](<github-user-attachments-url>)
```

Update the PR:

```bash
gh pr edit $PR_NUMBER --body "$NEW_BODY"
```

---

## Step 10: Cleanup

Remove the temporary Default cookies copy if one was created:

```bash
rm ~/Library/Application\ Support/Google/Chrome/Default/Cookies 2>/dev/null
# Only if Default/ was empty before (don't delete real Default profile cookies)
```

Output the PR URL and confirm screenshots were added:

```
Screenshots added to PR #<number>:
- <Page Name 1> ✓
- <Page Name 2> ✓
- <Page Name 3> ✓

<PR URL>
```

---

## Important Rules

- **Never delete existing PR body content.** Always read the current body and append.
- **Always verify screenshots visually** using the Read tool before uploading.
- **Handle Chrome profile issues gracefully.** Most users don't use the Default profile.
- **Clean up after yourself.** Remove temporary cookie copies.
- **If GitHub upload fails**, fall back to asking the user to drag-drop the local
  screenshots (in `tmp/screenshots/`) into the PR manually.
- **Don't commit screenshots to the repo.** They go to GitHub's user-attachments CDN only.
- **If the Keychain prompt blocks**, tell the user what dialog to look for and wait.
