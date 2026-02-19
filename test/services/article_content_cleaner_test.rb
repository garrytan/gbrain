require "test_helper"

class ArticleContentCleanerServiceTest < ActiveSupport::TestCase
  # ── Basic behavior ──

  test "returns empty string for blank input" do
    assert_equal "", ArticleContentCleanerService.clean(nil)
    assert_equal "", ArticleContentCleanerService.clean("")
    assert_equal "", ArticleContentCleanerService.clean("   ")
  end

  test "preserves plain article text" do
    content = "San Francisco's new housing policy aims to build 82,000 units by 2031.\n\nMayor London Breed announced the plan at City Hall on Tuesday."
    cleaned = ArticleContentCleanerService.clean(content)
    assert_includes cleaned, "San Francisco's new housing policy"
    assert_includes cleaned, "Mayor London Breed announced"
  end

  test "preserves block quotes" do
    content = "The senator said:\n\n> \"We need to act now on housing reform.\"\n\nThe crowd cheered."
    cleaned = ArticleContentCleanerService.clean(content)
    assert_includes cleaned, "We need to act now"
    assert_includes cleaned, "The crowd cheered"
  end

  # ── Markdown images ──

  test "removes standalone markdown images" do
    content = "Article starts here.\n\n![A photo of City Hall](https://example.com/photo.jpg)\n\nArticle continues."
    cleaned = ArticleContentCleanerService.clean(content)
    assert_includes cleaned, "Article starts here"
    assert_includes cleaned, "Article continues"
    refute_includes cleaned, "![A photo"
    refute_includes cleaned, "example.com/photo.jpg"
  end

  test "removes inline images from paragraphs" do
    content = "The mayor ![photo](https://example.com/img.jpg) signed the bill."
    cleaned = ArticleContentCleanerService.clean(content)
    assert_includes cleaned, "The mayor"
    assert_includes cleaned, "signed the bill"
    refute_includes cleaned, "example.com/img"
  end

  test "removes base64-encoded images" do
    content = "Text before.\n\n[![alt](<Base64-Image-Removed>)](link)\n\nText after."
    cleaned = ArticleContentCleanerService.clean(content)
    assert_includes cleaned, "Text before"
    assert_includes cleaned, "Text after"
    refute_includes cleaned, "Base64"
  end

  # ── Empty and standalone links ──

  test "removes empty-text links" do
    content = "Article text here.\n\n[](https://example.com/somewhere)\n\nMore text."
    cleaned = ArticleContentCleanerService.clean(content)
    assert_includes cleaned, "Article text here"
    assert_includes cleaned, "More text"
    refute_includes cleaned, "[](https"
  end

  test "removes standalone link-only lines but keeps inline links as text" do
    content = "[Bay Area News](https://example.com/bay-area)\n\nThe [housing crisis](https://example.com/housing) worsens."
    cleaned = ArticleContentCleanerService.clean(content)
    refute_includes cleaned, "[Bay Area News]"
    assert_includes cleaned, "housing crisis"
    refute_includes cleaned, "example.com/housing"
  end

  test "converts inline links to plain text" do
    content = "According to [the Chronicle](https://sfchronicle.com), prices have risen."
    cleaned = ArticleContentCleanerService.clean(content)
    assert_includes cleaned, "According to the Chronicle, prices have risen"
    refute_includes cleaned, "sfchronicle.com"
  end

  # ── Social sharing ──

  test "removes social sharing list items" do
    content = "Article text.\n\n- [Facebook](https://facebook.com/share)\n- [Twitter](https://twitter.com/intent)\n- [WhatsApp](https://wa.me/?text=)\n\nMore article."
    cleaned = ArticleContentCleanerService.clean(content)
    assert_includes cleaned, "Article text"
    assert_includes cleaned, "More article"
    refute_includes cleaned, "Facebook"
    refute_includes cleaned, "Twitter"
    refute_includes cleaned, "WhatsApp"
  end

  test "removes Share This line" do
    content = "Content here.\n\nShare This\n\nMore content."
    cleaned = ArticleContentCleanerService.clean(content)
    assert_includes cleaned, "Content here"
    refute_includes cleaned, "Share This"
  end

  # ── Navigation and chrome ──

  test "removes skip-to-content links" do
    content = "[Skip to main content](https://example.com#main)\n\nArticle title and body here."
    cleaned = ArticleContentCleanerService.clean(content)
    refute_includes cleaned, "Skip to"
    assert_includes cleaned, "Article title and body"
  end

  test "removes breadcrumb navigation" do
    content = "[Bay Area](https://example.com/bay)// [Real Estate](https://example.com/re)\n\n# Housing prices rise in SF"
    cleaned = ArticleContentCleanerService.clean(content)
    refute_includes cleaned, "[Bay Area]"
    assert_includes cleaned, "Housing prices rise"
  end

  test "removes Sign inJoin nav fragment" do
    content = "Sign inJoin\n\nActual article content here."
    cleaned = ArticleContentCleanerService.clean(content)
    refute_includes cleaned, "Sign inJoin"
    assert_includes cleaned, "Actual article content"
  end

  # ── SF Chronicle specific ──

  test "removes SF Chronicle logo header" do
    content = "San Francisco Chronicle LogoHearst Newspapers Logo\n\n# Article Title\n\nArticle body."
    cleaned = ArticleContentCleanerService.clean(content)
    refute_includes cleaned, "Chronicle Logo"
    refute_includes cleaned, "Hearst Newspapers"
    assert_includes cleaned, "Article body"
  end

  test "removes Top of the News section at end" do
    content = "Article body here.\n\nTop of the News\n\n[Warriors](https://example.com)\n\n[Climate](https://example.com)"
    cleaned = ArticleContentCleanerService.clean(content)
    assert_includes cleaned, "Article body here"
    refute_includes cleaned, "Top of the News"
    refute_includes cleaned, "Warriors"
  end

  test "removes audio player widgets" do
    content = "Article text.\n\nEverlit Audio Player\n\nListen Now:\n\nArticle title\n\nAbout 5 Minutes\n\n0:00\n\n5:17\n\n0:00/5:17\n\n1x\n\nMore article text."
    cleaned = ArticleContentCleanerService.clean(content)
    assert_includes cleaned, "Article text"
    assert_includes cleaned, "More article text"
    refute_includes cleaned, "Everlit Audio"
    refute_includes cleaned, "Listen Now"
  end

  # ── SF Examiner specific ──

  test "removes article owner/edit blocks" do
    content = "You are the owner of this article.\n\n[Edit Article](https://example.com/edit)\n\nActual article text."
    cleaned = ArticleContentCleanerService.clean(content)
    refute_includes cleaned, "owner of this article"
    assert_includes cleaned, "Actual article text"
  end

  test "removes reCAPTCHA blocks" do
    content = "Article ending.\n\nreCAPTCHA\n\nRecaptcha requires verification.\n\nprotected by **reCAPTCHA**\n\nreCAPTCHA"
    cleaned = ArticleContentCleanerService.clean(content)
    assert_includes cleaned, "Article ending"
    refute_includes cleaned, "reCAPTCHA"
    refute_includes cleaned, "Recaptcha"
  end

  # ── 48 Hills specific ──

  test "removes login/signup form blocks" do
    content = "Article content.\n\nSign in\n\nWelcome!Log into your account\n\nyour username\n\nyour password\n\nForgot your password?\n\nMore content."
    cleaned = ArticleContentCleanerService.clean(content)
    assert_includes cleaned, "Article content"
    refute_includes cleaned, "Welcome!Log into"
    refute_includes cleaned, "your username"
  end

  # ── Mission Local specific ──

  test "removes comment form sections" do
    content = "Article body.\n\n## Leave a comment\n\nPlease keep your comments short.\n\nName \\*\n\nEmail \\*\n\nWebsite\n\nΔ"
    cleaned = ArticleContentCleanerService.clean(content)
    assert_includes cleaned, "Article body"
    refute_includes cleaned, "Leave a comment"
    refute_includes cleaned, "Name \\*"
  end

  test "removes Reply links" do
    content = "A comment was left.\n\n[Reply](https://example.com/comment#reply)\n\nAnother comment."
    cleaned = ArticleContentCleanerService.clean(content)
    refute_includes cleaned, "[Reply]"
  end

  test "removes sign-in modal at end" do
    content = "Article text.\n\n## Sign in\n\nClose\n\nSign in with Google\n\nOr\n\nEmail address\n\nEnter your password\n\nLink\n\nCopy link"
    cleaned = ArticleContentCleanerService.clean(content)
    assert_includes cleaned, "Article text"
    refute_includes cleaned, "Sign in with Google"
    refute_includes cleaned, "Copy link"
  end

  # ── Audio player controls ──

  test "removes audio player speed settings and language options" do
    content = "Article.\n\n0.5\n0.6\n0.7\n1.0\n1.5\n2.0\n\nEnglish\nDeutsch\nFrançais\nEspañol\n\nMore article."
    cleaned = ArticleContentCleanerService.clean(content)
    assert_includes cleaned, "Article"
    assert_includes cleaned, "More article"
    refute_includes cleaned, "\n0.5\n"
    refute_includes cleaned, "\n2.0\n"
    refute_includes cleaned, "\nDeutsch\n"
  end

  test "removes Print / Save / Copy article link action items" do
    content = "Article body.\n\n- Print\n- Copy article link\n- Save\n\nMore content."
    cleaned = ArticleContentCleanerService.clean(content)
    assert_includes cleaned, "Article body"
    refute_match(/^\s*-?\s*Print\s*$/m, cleaned)
    refute_match(/^\s*-?\s*Save\s*$/m, cleaned)
  end

  # ── Escaped backslashes ──

  test "removes standalone escaped backslash lines" do
    content = "Some text.\n\n\\\\\n\\\\\n\nMore text."
    cleaned = ArticleContentCleanerService.clean(content)
    assert_includes cleaned, "Some text"
    assert_includes cleaned, "More text"
    refute_match(/^\\\\$/m, cleaned)
  end

  # ── Whitespace normalization ──

  test "collapses excessive blank lines" do
    content = "Paragraph one.\n\n\n\n\n\nParagraph two."
    cleaned = ArticleContentCleanerService.clean(content)
    refute_includes cleaned, "\n\n\n"
    assert_includes cleaned, "Paragraph one.\n\nParagraph two."
  end

  test "strips leading and trailing whitespace" do
    content = "\n\n  Article text.\n\n"
    cleaned = ArticleContentCleanerService.clean(content)
    assert_equal "Article text.", cleaned
  end

  # ── Newsletter / subscribe CTAs ──

  test "removes subscribe/newsletter CTA lines" do
    content = "Article.\n\nSubscribe to our daily newsletter updates\n\nSign up for our newsletter\n\nMore article."
    cleaned = ArticleContentCleanerService.clean(content)
    assert_includes cleaned, "Article"
    refute_includes cleaned, "Subscribe to our"
    refute_includes cleaned, "Sign up for our"
  end

  # ── URL and encoded junk ──

  test "removes pure URL lines" do
    content = "Article text.\n\nhttps://example.com/some/long/url/here\n\nMore text."
    cleaned = ArticleContentCleanerService.clean(content)
    assert_includes cleaned, "Article text"
    assert_includes cleaned, "More text"
    refute_includes cleaned, "https://example.com"
  end

  test "removes URL-encoded junk" do
    junk = "%26utm_source%3Dnewsletter%26utm_medium%3Demail%26utm_campaign%3D" + "x" * 60
    content = "Article text.\n\n#{junk}\n\nMore text."
    cleaned = ArticleContentCleanerService.clean(content)
    assert_includes cleaned, "Article text"
    refute_includes cleaned, "%26utm_source"
  end

  # ── Integration: realistic content ──

  test "preserves article substance while removing chrome from mixed content" do
    content = <<~CONTENT
      [Skip to content](https://example.com#main)

      San Francisco Chronicle LogoHearst Newspapers Logo

      [Bay Area](https://example.com/bay)// [Real Estate](https://example.com/re)

      # Housing Crisis Deepens in Bay Area

      By [Sarah Chen](https://example.com/author), Staff WriterJan 22, 2026

      Share This

      - [Facebook](https://facebook.com/share)
      - [Twitter](https://twitter.com/intent)

      San Francisco's housing market saw a dramatic shift in 2025, with median rents
      climbing 15% year-over-year according to new data from the city's rent board.

      "We're seeing families priced out at an alarming rate," said Dr. Maria Gonzalez,
      a housing policy researcher at UC Berkeley.

      ![Apartment buildings](https://example.com/photo.jpg)

      The crisis has prompted city officials to fast-track 5,000 new affordable units.

      Top of the News

      [Warriors vs Lakers](https://example.com/sports)

      Let's Play
    CONTENT

    cleaned = ArticleContentCleanerService.clean(content)

    # Article substance preserved
    assert_includes cleaned, "Housing Crisis Deepens"
    assert_includes cleaned, "San Francisco's housing market"
    assert_includes cleaned, "median rents"
    assert_includes cleaned, "climbing 15%"
    assert_includes cleaned, "Dr. Maria Gonzalez"
    assert_includes cleaned, "housing policy researcher"
    assert_includes cleaned, "5,000 new affordable units"

    # Chrome removed
    refute_includes cleaned, "Skip to content"
    refute_includes cleaned, "Chronicle Logo"
    refute_includes cleaned, "Share This"
    refute_includes cleaned, "Facebook"
    refute_includes cleaned, "Twitter"
    refute_includes cleaned, "Top of the News"
    refute_includes cleaned, "Let's Play"
    refute_includes cleaned, "example.com/photo.jpg"
  end
end

# ── Concern delegation test ──

class ArticleContentCleanerConcernTest < ActiveSupport::TestCase
  include ArticleContentCleaner

  test "concern delegates to ArticleContentCleanerService" do
    input = "Some article text.\n\n[Skip to content](https://example.com)\n\nMore text."
    assert_equal ArticleContentCleanerService.clean(input), clean_markdown_content(input)
  end
end
