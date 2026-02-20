# Regex-based cleaner for Firecrawl markdown content.
# Strips navigation, ads, sharing widgets, forms, and other non-article junk.
#
# Firecrawl already returns mostly-clean markdown via `only_main_content: true`,
# so this handles the remaining ~20% of junk that leaks through.
#
# Processing pipeline (4 phases, applied sequentially):
#
#   raw markdown
#       │
#       ▼
#   Phase 1: Block-level removal
#   (multi-line regex: login forms, audio players, comment sections, footers)
#       │
#       ▼
#   Phase 2: Line-level filtering
#   (reject individual lines: nav links, share buttons, timestamps, UI artifacts)
#       │
#       ▼
#   Phase 3: Inline cleanup
#   (strip images, empty links, convert [text](url) → text within paragraphs)
#       │
#       ▼
#   Phase 4: Whitespace normalization
#   (collapse blank lines, trim)
#       │
#       ▼
#   cleaned article text
#
class ArticleContentCleanerService
  # Takes raw Firecrawl markdown, returns cleaned article text.
  def self.clean(raw_text)
    return "" if raw_text.blank?

    text = raw_text.dup

    # ── Phase 0: Strip header/nav junk before article content ──
    # Firecrawl sometimes includes site nav, login forms, and category menus
    # before the article heading. Strip everything before the first # heading.
    # Affects: 48 Hills (100%), GrowSF (90%), Mission Local (20%).
    if text =~ /^(#\s+.+)$/m
      heading_pos = text.index($1)
      text = text[heading_pos..] if heading_pos && heading_pos > 100
    end

    # ── Phase 1: Block-level removal (multi-line patterns) ──

    # Audio/video player widgets (SF Chronicle Everlit, generic)
    text.gsub!(/Everlit Audio Player.*?(?=\n\n[A-Z]|\n\n#|\z)/m, "")
    text.gsub!(/Listen Now:.*?(?:\d+:\d+\/?){1,3}.*?\n/m, "")
    text.gsub!(/\d+:\d+\s*\n\s*\d+:\d+\s*\n\s*\d+:\d+\/\d+:\d+\s*\n\s*\dx\s*\n/m, "")

    # Login/signup form blocks (48 Hills, Mission Local)
    text.gsub!(/Sign in\s*\n\s*Welcome!Log into your account.*?(?:Forgot your password\?.*?\n|Back\s*\n)/m, "")
    text.gsub!(/Sign up\s*\n\s*Welcome!Register for an account.*?(?:A password will be e-mailed to you\.\s*\n)/m, "")
    text.gsub!(/Password recovery\s*\n\s*Recover your password.*?(?:Search\s*\n)/m, "")

    # Comment form sections (Mission Local)
    text.gsub!(/## Leave a comment.*?\z/m, "")
    text.gsub!(/## Sign in\s*\n.*?(?:Copy link|Link)\s*\z/m, "")
    text.gsub!(/Name \\\*\s*\n\s*Email \\\*.*?(?:Website\s*\n|Δ\s*\n)/m, "")

    # reCAPTCHA blocks (SF Examiner)
    text.gsub!(/reCAPTCHA.*?(?:Terms\))\s*\n/m, "")
    text.gsub!(/Recaptcha requires verification\..*?\n/m, "")
    text.gsub!(/protected by \*\*reCAPTCHA\*\*.*?\n/m, "")
    text.gsub!(/^reCAPTCHA\s*$/m, "")

    # "Top of the News" / "Most Popular" / sidebar sections (SF Chronicle)
    text.gsub!(/^Top of the News\s*\n[\s\S]*?\z/m, "")
    text.gsub!(/^Most Popular\s*\n[\s\S]*?(?=\n##|\n---|\z)/m, "")
    text.gsub!(/^Your Daily Puzzles[\s\S]*\z/m, "")
    text.gsub!(/^Let's Play[\s\S]*\z/m, "")

    # "Related" / "Read more" / "You might also like" sections (everything after)
    text.sub!(/^(?:\#{1,4}\s+)?(?:You might also like|Recommended).*\z/mi, "")
    text.gsub!(/^(?:Related|Read more|More from)[:\s].*?(?=\n\n[A-Z]|\n##|\z)/mi, "")

    # Site footer: "official publication of..." and everything after (48 Hills, others)
    text.sub!(/^[^\n]*(?:official publication|is a project) of (?:the )?(?:non-profit|nonprofit).*\z/mi, "")

    # Pagination / related article blocks: prev-page/next-page links signal end of article
    # Must run before Phase 3 strips link text, since prev-page is inside a link
    text.sub!(/^[^\n]*prev-page[^\n]*\n?[\s\S]*\z/mi, "")

    # Pagination with images: "Previous![...](...)1![...](...)...Next" (GrowSF)
    text.sub!(/^Previous!\[.*\z/mi, "")

    # Related article listings: consecutive ### headings that are links (48 Hills sidebar)
    # Pattern: ### [Title](url) followed by short description and [Author](url)-
    text.gsub!(/(?:^###\s+\[.+?\]\(https?:\/\/[^\)]+\)\s*\n(?:[^\n#]{0,200}\n){0,3}){2,}/m, "")

    # Footer navigation blocks (48 Hills category links)
    # Pattern: #### Category heading followed by a line of [Link](url) [Link](url) ...
    text.gsub!(/(?:^\#{4}\s+\w+\s*\n(?:\s*\[[^\]]+\]\(https?:\/\/[^\)]+\)\s*)+\n?){2,}/m, "")

    # Footer "Connect" / "Special Sections" blocks (48 Hills)
    text.gsub!(/^(?:Special Sections|Connect)\s*\n(?:\s*\[.*?\]\(.*?\)\s*\n?)+/m, "")

    # SF Chronicle logo/header
    text.gsub!(/^.*?San Francisco Chronicle Logo.*?Logo\s*\n?/i, "")
    text.gsub!(/^.*?Hearst Newspapers Logo\s*\n?/i, "")

    # SF Examiner article owner/edit blocks
    text.gsub!(/You are the owner of this article\..*?\n/m, "")
    text.gsub!(/You have permission to edit this article\..*?\n/m, "")
    text.gsub!(/\[Edit Article\]\(.*?\).*?\n/m, "")
    text.gsub!(/\[Edit\]\(.*?\)\s*Close\s*\n/m, "")

    # Prev/Next article navigation (SF Examiner)
    text.gsub!(/\[Prev\]\(.*?\).*?(?:Next Up|Previous).*?(?:#.*?\n\s*.*?\n)+/m, "")
    text.gsub!(/\[Next\]\(.*?\).*?Next Up\s*\n(?:#.*?\n\s*.*?\n)+/m, "")

    # E-edition / print edition promos (SF Examiner)
    text.gsub!(/\[(?:Sunday|Daily|Weekly) (?:Real Estate|Edition).*?\]\(.*?\).*?\n/mi, "")

    # Trinity Audio player blocks (SF Examiner)
    text.gsub!(/Trinity Player\s*\n.*?(?:Trinity Audio.*?\n)/m, "")
    text.gsub!(/\*\*Powered by\*\*\s*\[?Trinity Audio\]?\(?.*?\)?\s*\n/m, "")

    # "The Latest" / "Latest" / "Tags" article listing sections (SF Examiner, 48 Hills footer)
    text.sub!(/^\#{1,4}\s+(?:The )?Latest\s*\n[\s\S]*\z/m, "")
    text.gsub!(/^\#{1,4}\s+Tags\s*\n[\s\S]*?(?=\n\#{1,4}\s+[A-Z]|\z)/m, "")

    # Comment sections (Mission Local - full block including Reply links)
    text.gsub!(/Please keep your comments.*?Cancel reply.*?\n/m, "")
    text.gsub!(/Your email address will not be published.*?\n/m, "")
    text.gsub!(/Comment\s*\\\*\s*\n/m, "")

    # Author bio blocks (Mission Local gravatar + author link pattern)
    text.gsub!(/\[!\[.*?gravatar\.com.*?\].*?More by.*?\n/m, "")

    # Tag list blocks: "- Tags" followed by many "- [Tag](url)" or "- Tag" lines (48 Hills)
    text.gsub!(/^-\s+Tags\s*\n(?:-\s+(?:\[[\w\s&]+\]\(https?:\/\/[^\)]+\)|[\w\s&]+)\s*\n){3,}/m, "")

    # Social sharing blocks: [Share on Facebook](url) [Share on X](url) ... (48 Hills, others)
    text.gsub!(/^\[Share on (?:Facebook|X|Twitter).*\n/m, "")
    text.gsub!(/^Share on (?:Facebook|X|Twitter).*\n/m, "")

    # "welcomes comments" / "join the conversation" editorial footers (48 Hills)
    text.sub!(/^[^\n]*welcomes comments[^\n]*\n?[\s\S]{0,200}(?:conversation|Instagram|Twitter|Facebook)[^\n]*\n?/mi, "")

    # Newsletter signup blocks: "Sign up for the..." + description (GrowSF, others)
    text.sub!(/^Sign up for the \w.*(?:newsletter|report|roundup).*\n[\s\S]*\z/mi, "")

    # Action widgets: "Generate a Personalized Email..." + form fields (GrowSF)
    text.sub!(/^\#{1,4}\s+Generate a Personalized Email.*\n[\s\S]*\z/mi, "")

    # ── Phase 2: Line-level filtering ──

    text = text.lines.reject { |line|
      stripped = line.strip

      # Skip-to-content links
      stripped.match?(/^\[Skip to (?:main )?content\]/i) ||

      # Standalone markdown images: ![alt](url) — BUT keep if part of a paragraph
      (stripped.match?(/^!\[.*?\]\(.*?\)/) && !stripped.match?(/^!\[.*?\]\(.*?\).{20,}/)) ||

      # Base64-encoded images
      stripped.match?(/^\[?\s*!\[.*?\]\(data:image\//) ||
      stripped.match?(/^<Base64-Image-Removed>/) ||

      # Standalone link-only lines (nav, sharing, category links)
      stripped.match?(/^\[[\w\s\-&,.']+\]\(https?:\/\/[^\)]+\)$/) ||

      # Empty-text links: [](url)
      stripped.match?(/^\[\]\(https?:\/\//) ||

      # Markdown list items that are just links (sharing menus, nav, action items)
      stripped.match?(/^-\s+\[(Facebook|Twitter|WhatsApp|SMS|Email|LinkedIn|Reddit|Pinterest|Save|Print)\]\(/) ||

      # Reply links (comment sections)
      stripped.match?(/^\[Reply\]\(/) ||

      # Share/follow/social lines
      stripped.match?(/^Share (?:This|this|to Facebook|on)/i) ||
      stripped.match?(/^Share on Facebook/i) ||
      stripped.match?(/^(?:Follow us on|Find .* on (?:Facebook|Twitter|Email))/i) ||

      # Subscribe/newsletter CTAs
      stripped.match?(/^(?:Subscribe|Sign up for|Get our|Join our)\s.*(?:newsletter|updates|email)/i) ||
      stripped.match?(/^(?:Sign up|Subscribe)$/i) ||
      stripped.match?(/^(?:Newsletter|Become a Member|Advertise|Privacy Policy|Contact)$/i) ||
      stripped.match?(/^Your email address$/i) ||

      # "Advertisement" / "Sponsored" markers
      stripped.match?(/^(?:Advertisement|Sponsored|Article continues (?:below|after))/i) ||

      # Pure URL lines
      stripped.match?(/^https?:\/\/\S+$/) ||

      # URL-encoded junk lines
      stripped.match?(/^[%&=\w]{100,}$/) ||

      # Breadcrumb navigation (e.g., "[Bay Area](url)// [Real Estate](url)")
      stripped.match?(/^\[[\w\s]+\]\(.*?\)\s*\/\/\s*\[/) ||

      # Photo/image credits on their own line
      (stripped.match?(/^(?:Photo|Image|Illustration|Graphic)(?:\s+(?:by|courtesy|credit|via))?\s*[:]/i) && stripped.length < 100) ||

      # Audio player timestamp lines and controls
      stripped.match?(/^(?:About )?\d+ (?:Minutes?|Seconds?|Hours?)$/i) ||
      stripped.match?(/^\d+:\d+$/) ||
      stripped.match?(/^\d+:\d+\/\d+:\d+$/) ||
      stripped.match?(/^--:--$/) ||
      stripped.match?(/^[0-9.]+x$/) ||

      # Audio player speed settings (0.5, 0.6, ..., 2.0 on their own line)
      stripped.match?(/^\d\.\d{1,2}$/) ||

      # Audio player language options
      stripped.match?(/^(?:English|Deutsch|Français|Español|中文|Italiano|Português)$/i) ||

      # "Listen now" / "Listen to this article"
      stripped.match?(/^Listen (?:now|to this article)/i) ||

      # Print / Save / Copy article link action items
      stripped.match?(/^-?\s*Print$/) ||
      stripped.match?(/^-?\s*Copy article link$/) ||
      stripped.match?(/^-?\s*Save$/) ||

      # "Next Up" remnants
      stripped == "Next Up" ||

      # "Close" / "✕" dismiss buttons
      stripped.match?(/^(?:Close|✕)$/) ||

      # "Sign inJoin" type nav fragments
      stripped.match?(/^Sign inJoin$/i) ||

      # Lines that are just escaped backslashes (markdown artifacts)
      stripped.match?(/^\\+$/) ||

      # Single short words / UI artifacts
      stripped == "Search" ||
      stripped == "Back" ||
      stripped == "Link" ||
      stripped == "Copy link" ||
      stripped == "Δ" ||
      stripped == "Or" ||
      stripped == "To:" ||
      stripped == "Generate Email" ||

      # Standalone date stamps (in article listing sections): "Jan 26, 2026"
      stripped.match?(/^(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2},\s+\d{4}$/) ||

      # Relative time stamps: "7 hrs ago", "2 days ago"
      stripped.match?(/^\d+\s+(?:hrs?|days?|min|weeks?)\s+ago$/i) ||

      # Standalone numbers (page counts, timestamps)
      stripped.match?(/^\d{1,2}$/) ||

      # "1 of 3" image gallery counters
      stripped.match?(/^\d+ of \d+$/) ||

      # Form field labels followed by asterisks
      stripped.match?(/^(?:Name|Email|Website|Phone|Address|Password|Username|Comment)\s*\\\*?\s*$/) ||

      # "Enter your/the" form prompts
      stripped.match?(/^Enter (?:your|the) (?:email|password|code|username)/i) ||

      # Resend code / magic link prompts
      stripped.match?(/^(?:Continue|Resend code|Email me|Sign in by entering)/i) ||

      # "Forgot password" links
      stripped.match?(/^\[Forgot (?:your )?password/i) ||

      # Cancel reply
      stripped.match?(/^\[?Cancel reply\]?/) ||

      # Required fields / email not published
      stripped.match?(/Required fields are marked/) ||
      stripped.match?(/email address will not be published/) ||

      # "More by" author links
      stripped.match?(/^\[?More by\s/i) ||

      # Gravatar URLs
      stripped.match?(/gravatar\.com/) ||

      # x.com / twitter profile links as standalone
      stripped.match?(/^-?\s*\[x\]\(https:\/\/x\.com/) ||

      # E-edition images (SF Examiner)
      stripped.match?(/^!\[.*?(?:Real Estate|Edition).*?\]/) ||

      # Google Preferred Source (SF Chronicle)
      stripped.match?(/Google\s+Preferred\s+Source/i) ||

      # Cart links (48 Hills)
      stripped.match?(/^\[Cart\]\(/) ||

      # "Powered by" lines
      stripped.match?(/^\*?\*?Powered by\*?\*?/i) ||

      # Trinity Audio remnants
      stripped.match?(/^Trinity (?:Audio|Player)$/i) ||

      # Standalone section labels (48 Hills related article sections)
      stripped.match?(/^(?:News \+ Politics|Arts \+ Culture|Culture)$/) ||

      # Pagination fragments ("Previous1181920Next", "Read more](url)")
      stripped.match?(/^Previous\d+Next$/i) ||
      stripped.match?(/^Read more\]\(https?:\/\//)
    }.join

    # ── Phase 3: Inline cleanup ──

    # Remove inline markdown images within text paragraphs (keep the surrounding text)
    text.gsub!(/!\[[^\]]*\]\([^\)]+\)/, "")

    # Remove empty-text links: [](url) — junk from bad markdown conversion
    text.gsub!(/\[\]\(https?:\/\/[^\)]+\)/, "")

    # Remove inline links but keep the link text: [text](url) → text
    # Only for links where text is actual words (not URLs)
    text.gsub!(/\[([^\]]{1,80})\]\(https?:\/\/[^\)]+\)/) { $1 }

    # Remove orphaned brackets/parens from stripped content
    text.gsub!(/^\s*[)\]]+\s*$/, "")

    # Remove URL-encoded junk fragments within lines
    text.gsub!(/%[0-9A-Fa-f]{2}[^)\s]{50,}/, "")

    # ── Phase 4: Whitespace normalization ──

    # Collapse 3+ newlines to 2
    text.gsub!(/\n{3,}/, "\n\n")

    # Remove leading/trailing whitespace
    text.strip!

    text
  end
end
