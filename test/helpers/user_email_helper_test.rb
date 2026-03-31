require "test_helper"

class UserEmailHelperTest < ActionView::TestCase
  include UserEmailHelper

  # --- body_to_html tests ---

  test "returns empty string for blank body" do
    assert_equal "", body_to_html(nil)
    assert_equal "", body_to_html("")
  end

  test "converts double newlines to Gmail div format with blank line" do
    result = body_to_html("Hello\n\nWorld")
    assert_includes result, "Hello"
    assert_includes result, "<div><br></div>"
    assert_includes result, "<div>World</div>"
  end

  test "converts single newlines to Gmail div format" do
    result = body_to_html("Hello\nWorld")
    assert_includes result, "Hello"
    assert_includes result, "<div>World</div>"
    refute_includes result, "<br><br>"
  end

  test "converts article markdown links to titled anchor tags" do
    result = body_to_html("[Housing Bill](https://garryslist.org/posts/housing-bill)")
    assert_includes result, '<a href='
    assert_includes result, ">Housing Bill</a>"
    assert_includes result, "utm_source=digest"
  end

  test "strips non-article markdown links to plain text" do
    result = body_to_html("[Click here](https://example.com)")
    refute_includes result, '<a href="https://example.com'
    assert_includes result, "Click here"
  end

  test "removes bare URL line after converted article markdown link" do
    input = "**[Housing Bill](https://garryslist.org/posts/housing)**\nhttps://garryslist.org/posts/housing"
    result = body_to_html(input)
    assert_includes result, ">Housing Bill</a>"
    # The bare URL should be removed, not shown as a second link
    refute_match %r{>https://garryslist\.org/posts/housing</a>}, result
  end

  test "bold wrapping around article markdown link produces b>a nesting" do
    result = body_to_html("**[SB 1234](https://garryslist.org/posts/sb-1234)**")
    assert_includes result, "<b><a href="
    assert_includes result, ">SB 1234</a></b>"
  end

  test "non-article markdown links are stripped so downstream handlers work" do
    magic = { apply: "http://localhost:3179/auth/magic_link/TOKEN?redirect_to=%2Fapply" }
    result = body_to_html("[Apply Now](https://garryslist.org/apply)\nhttps://garryslist.org/apply", magic_link_urls: magic)
    # The markdown link should be stripped to plain text, magic link handler takes the bare URL
    assert_includes result, "Apply Now"
    assert_includes result, "magic_link/TOKEN"
  end

  test "strips em dashes and replaces with commas" do
    result = body_to_html("What you shared about your grandma — that's everything")
    refute_includes result, "—"
    assert_includes result, "grandma, that"
  end

  test "converts bold notation to b tags" do
    result = body_to_html("**In California politics:**")
    assert_includes result, "<b>In California politics:</b>"
  end

  test "converts underline notation to u tags" do
    result = body_to_html("__On housing__")
    assert_includes result, "<u>On housing</u>"
  end

  test "bare URLs get UTM params" do
    result = body_to_html("https://garryslist.org/posts/test")
    assert_includes result, "utm_source=digest"
    assert_includes result, "utm_medium=email"
  end

  test "html version resolves captioned media tags without showing caption" do
    result = body_to_html("Before\n{{media:999|Photo of City Hall}}\nAfter")
    refute_includes result, "{{media:"
    refute_includes result, "Photo of City Hall"
    assert_includes result, "Before"
    assert_includes result, "After"
  end

  # --- body_to_text tests ---

  test "text version strips media tags" do
    result = body_to_text("Before\n{{media:123}}\nAfter")
    refute_includes result, "{{media:"
    assert_includes result, "Before"
    assert_includes result, "After"
  end

  test "text version strips media tags with captions" do
    result = body_to_text("Before\n{{media:42|Photo of City Hall}}\nAfter")
    refute_includes result, "{{media:"
    refute_includes result, "Photo of City Hall"
    assert_includes result, "Before"
    assert_includes result, "After"
  end

  test "text version strips bold markers" do
    result = body_to_text("**In California politics:**")
    refute_includes result, "**"
    assert_includes result, "In California politics:"
  end

  test "text version returns empty string for blank body" do
    assert_equal "", body_to_text(nil)
    assert_equal "", body_to_text("")
  end

  # --- backward compat aliases ---

  test "digest_body_to_html alias works" do
    result = digest_body_to_html("Hello\n\nWorld")
    assert_includes result, "Hello"
    assert_includes result, "<div><br></div>"
    assert_includes result, "<div>World</div>"
  end

  test "digest_body_to_text alias works" do
    result = digest_body_to_text("**bold**")
    assert_includes result, "bold"
    refute_includes result, "**"
  end

  # --- magic link tests ---

  test "magic link replaces garryslist.org/apply with pretty display text" do
    magic = { apply: "http://localhost:3179/auth/magic_link/TOKEN?redirect_to=%2Fapply", account: "http://localhost:3179/auth/magic_link/TOKEN?redirect_to=%2Faccount" }
    result = body_to_html("Finish your application: https://garryslist.org/apply", magic_link_urls: magic)
    assert_includes result, 'garryslist.org/apply</a>'
    assert_includes result, "magic_link/TOKEN"
  end

  test "text version replaces URLs with magic links" do
    magic = { apply: "http://localhost:3179/auth/magic_link/TOKEN?redirect_to=%2Fapply", account: "http://localhost:3179/auth/magic_link/TOKEN?redirect_to=%2Faccount" }
    result = body_to_text("Finish: https://garryslist.org/apply\nManage: https://garryslist.org/account", magic_link_urls: magic)
    assert_includes result, "magic_link/TOKEN?redirect_to=%2Fapply"
    assert_includes result, "magic_link/TOKEN?redirect_to=%2Faccount"
  end

  # --- bare domain URL normalization ---

  test "bare garryslist.org/chat gets https:// prefix and becomes clickable" do
    result = body_to_html("Check out garryslist.org/chat for help")
    assert_includes result, 'href="https://garryslist.org/chat'
    assert_includes result, "garryslist.org/chat</a>"
  end

  test "bare garryslist.org/account gets https:// prefix and becomes clickable" do
    result = body_to_html("Manage preferences at garryslist.org/account")
    assert_includes result, 'href="https://garryslist.org/account'
  end

  test "bare garryslist.org/posts/slug gets https:// prefix and becomes clickable" do
    result = body_to_html("Read this:\ngarryslist.org/posts/housing-crisis")
    assert_includes result, 'href="https://garryslist.org/posts/housing-crisis'
  end

  test "already-prefixed https://garryslist.org URLs are not double-prefixed" do
    result = body_to_html("Visit https://garryslist.org/chat today")
    refute_includes result, "https://https://"
    assert_includes result, 'href="https://garryslist.org/chat'
  end

  # --- /chat magic link ---

  test "magic link replaces garryslist.org/chat with authenticated link" do
    magic = { chat: "http://localhost:3179/auth/magic_link/TOKEN?redirect_to=%2Fchat" }
    result = body_to_html("Try the chatbot at https://garryslist.org/chat", magic_link_urls: magic)
    assert_includes result, "magic_link/TOKEN"
    assert_includes result, 'garryslist.org/chat</a>'
    # Should NOT have a bare https://garryslist.org/chat URL left
    refute_match %r{https://garryslist\.org/chat(?!</a>)}, result
  end

  test "bare garryslist.org/chat with magic link gets normalized then authenticated" do
    magic = { chat: "http://localhost:3179/auth/magic_link/TOKEN?redirect_to=%2Fchat" }
    result = body_to_html("Try garryslist.org/chat today", magic_link_urls: magic)
    assert_includes result, "magic_link/TOKEN"
    assert_includes result, 'garryslist.org/chat</a>'
  end

  test "text version replaces bare garryslist.org/chat with magic link" do
    magic = { chat: "http://localhost:3179/auth/magic_link/TOKEN?redirect_to=%2Fchat" }
    result = body_to_text("Try garryslist.org/chat", magic_link_urls: magic)
    assert_includes result, "magic_link/TOKEN?redirect_to=%2Fchat"
    refute_includes result, "garryslist.org/chat"
  end

  # --- quoted_reply_html tests ---

  test "quoted_reply_html returns nil for nil reply" do
    assert_nil quoted_reply_html(nil)
  end

  test "quoted_reply_html uses html_body when available" do
    reply = OpenStruct.new(
      html_body: "<p>Hello <b>world</b></p>",
      extracted_body: "Hello world",
      raw_body: "Hello world",
      from_email: "user@example.com",
      received_at: Time.new(2026, 2, 10, 13, 30, 0)
    )
    result = quoted_reply_html(reply)
    assert_includes result, "gmail_quote"
    assert_includes result, "<blockquote"
    assert_includes result, "Hello"
    assert_includes result, "<b>world</b>"
    assert_includes result, "user@example.com wrote:"
  end

  test "quoted_reply_html falls back to plain text when no html_body" do
    reply = OpenStruct.new(
      html_body: nil,
      extracted_body: "Line one\nLine two",
      raw_body: "Line one\nLine two",
      from_email: "user@example.com",
      received_at: Time.new(2026, 2, 10, 13, 30, 0)
    )
    result = quoted_reply_html(reply)
    assert_includes result, "gmail_quote"
    assert_includes result, "Line one<br>Line two"
  end

  test "quoted_reply_html strips style tags from html_body" do
    reply = OpenStruct.new(
      html_body: '<style>.foo { color: red; }</style><p>Actual text</p>',
      extracted_body: "Actual text",
      raw_body: "Actual text",
      from_email: "user@example.com",
      received_at: Time.new(2026, 2, 10, 13, 30, 0)
    )
    result = quoted_reply_html(reply)
    assert_includes result, "Actual text"
    refute_includes result, ".foo"
    refute_includes result, "color: red"
  end

  test "quoted_reply_html strips HTML comments from html_body" do
    reply = OpenStruct.new(
      html_body: '<!-- comment --><p>Visible</p>',
      extracted_body: "Visible",
      raw_body: "Visible",
      from_email: "user@example.com",
      received_at: Time.new(2026, 2, 10, 13, 30, 0)
    )
    result = quoted_reply_html(reply)
    assert_includes result, "Visible"
    refute_includes result, "comment"
  end

  # --- quote_original tests ---

  test "quote_original returns nil for nil reply" do
    assert_nil quote_original(nil)
  end

  test "quote_original formats with > prefix and attribution" do
    reply = OpenStruct.new(
      extracted_body: "Thanks Garry!\nGreat stuff.",
      raw_body: "Thanks Garry!\nGreat stuff.",
      from_email: "user@example.com",
      received_at: Time.new(2026, 2, 10, 13, 30, 0)
    )
    result = quote_original(reply)
    assert_includes result, "On Feb 10, 2026"
    assert_includes result, "user@example.com wrote:"
    assert_includes result, "> Thanks Garry!"
    assert_includes result, "> Great stuff."
  end

  test "quote_original uses raw_body when extracted_body is nil" do
    reply = OpenStruct.new(
      extracted_body: nil,
      raw_body: "Raw content here",
      from_email: "user@example.com",
      received_at: nil
    )
    result = quote_original(reply)
    assert_includes result, "> Raw content here"
    assert_includes result, "recently"
  end

  # --- trailing punctuation fix in convert_inline_urls ---

  test "inline URL ending with period does not include period in link" do
    result = body_to_html("Check out https://garryslist.org/posts/housing.")
    assert_includes result, 'garryslist.org/posts/housing</a>.'
    refute_includes result, 'housing.</a>'
    refute_includes result, 'housing.?utm'
  end

  test "inline URL ending with comma does not include comma in link" do
    result = body_to_html("See https://garryslist.org/posts/test, and more")
    assert_includes result, 'garryslist.org/posts/test</a>,'
  end

  test "inline URL ending with closing paren does not include paren in link" do
    result = body_to_html("(see https://garryslist.org/posts/test)")
    assert_includes result, 'garryslist.org/posts/test</a>)'
  end

  # --- shorten_email_urls tests ---

  test "shorten_email_urls replaces garryslist.org links with gli.st short URLs" do
    user = users(:verified_user)
    result = body_to_html(
      "Read this:\nhttps://garryslist.org/posts/housing",
      shorten_links: true, link_user: user, link_context: { user_email_id: 42 }
    )
    assert_includes result, 'href="https://short.test/'
    assert_includes result, '?c='
    # Display text should still show original URL
    assert_includes result, 'garryslist.org/posts/housing</a>'
  end

  test "shorten_email_urls does not shorten magic link URLs" do
    user = users(:verified_user)
    magic = { apply: "http://localhost/auth/magic_link/TOKEN?redirect_to=%2Fapply" }
    result = body_to_html(
      "Apply: https://garryslist.org/apply",
      magic_link_urls: magic,
      shorten_links: true, link_user: user, link_context: { user_email_id: 42 }
    )
    # Magic link should remain as-is (not shortened)
    assert_includes result, "magic_link/TOKEN"
    refute_match %r{href="https://short\.test/[^"]*"[^>]*>garryslist\.org/apply</a>}, result
  end

  test "shorten_email_urls does not shorten external URLs" do
    user = users(:verified_user)
    result = body_to_html(
      "Check https://example.com/page",
      shorten_links: true, link_user: user, link_context: { user_email_id: 42 }
    )
    refute_includes result, 'href="https://short.test/'
  end

  test "shorten_email_urls works with titled article links" do
    user = users(:verified_user)
    result = body_to_html(
      "**[Housing Bill](https://garryslist.org/posts/housing)**\nhttps://garryslist.org/posts/housing",
      shorten_links: true, link_user: user, link_context: { user_email_id: 42 }
    )
    # Link should be shortened and display the title, not the URL
    assert_includes result, 'href="https://short.test/'
    assert_includes result, ">Housing Bill</a>"
  end

  test "shorten_email_urls gracefully falls back on ShortLink error" do
    user = users(:verified_user)
    ShortLink.stubs(:for_url).raises(RuntimeError, "DB error")
    result = body_to_html(
      "Read:\nhttps://garryslist.org/posts/test",
      shorten_links: true, link_user: user, link_context: { user_email_id: 42 }
    )
    # Should fall back to original URL with UTM params
    assert_includes result, 'href="https://garryslist.org/posts/test'
    assert_includes result, 'utm_source=digest'
  end

  test "shorten_email_urls is skipped when shorten_links is false" do
    user = users(:verified_user)
    result = body_to_html(
      "Read:\nhttps://garryslist.org/posts/housing",
      shorten_links: false, link_user: user, link_context: { user_email_id: 42 }
    )
    refute_includes result, 'href="https://short.test/'
    assert_includes result, 'garryslist.org/posts/housing'
  end

  test "shorten_email_urls is skipped when link_user is nil" do
    result = body_to_html(
      "Read:\nhttps://garryslist.org/posts/housing",
      shorten_links: true, link_user: nil, link_context: { user_email_id: 42 }
    )
    refute_includes result, 'href="https://short.test/'
  end

  # --- feature flag: email_images ---

  test "media tags are stripped when email_images flag is disabled" do
    FeatureFlag.stubs(:enabled?).with(:email_images).returns(false)
    FeatureFlag.stubs(:enabled?).with(:email_link_shortening).returns(true)
    result = body_to_html("Before\n{{media:999}}\nAfter")
    refute_includes result, "<img"
    refute_includes result, "{{media:"
    assert_includes result, "Before"
    assert_includes result, "After"
  end

  test "media tags are resolved when email_images flag is enabled" do
    FeatureFlag.stubs(:enabled?).with(:email_images).returns(true)
    FeatureFlag.stubs(:enabled?).with(:email_link_shortening).returns(true)
    ContentMedia.stubs(:find_by).with(id: 999).returns(OpenStruct.new(email_url: "https://cdn.example.com/img.jpg"))
    result = body_to_html("Before\n{{media:999}}\nAfter")
    assert_includes result, "<img"
    assert_includes result, "cdn.example.com/img.jpg"
  end

  # --- feature flag: email_link_shortening ---

  test "link shortening is skipped when email_link_shortening flag is disabled" do
    FeatureFlag.stubs(:enabled?).with(:email_images).returns(true)
    FeatureFlag.stubs(:enabled?).with(:email_link_shortening).returns(false)
    user = users(:verified_user)
    result = body_to_html(
      "Read:\nhttps://garryslist.org/posts/housing",
      shorten_links: true, link_user: user, link_context: { user_email_id: 42 }
    )
    refute_includes result, 'href="https://short.test/'
    assert_includes result, "garryslist.org/posts/housing"
  end

  # --- full welcome email pipeline (realistic LLM output) ---

  test "realistic welcome email body renders all links correctly" do
    magic = {
      apply: "http://localhost/auth/magic_link/T?redirect_to=%2Fapply",
      account: "http://localhost/auth/magic_link/T?redirect_to=%2Faccount",
      chat: "http://localhost/auth/magic_link/T?redirect_to=%2Fchat"
    }

    # This is what the LLM actually outputs — bare domain URLs, no https://
    body = <<~EMAIL
      Hey Jane,

      Your essay about ADU nightmares really hit home.

      You've got access to an AI chatbot at garryslist.org/chat that knows Bay Area politics.

      Check this out: **CAHSR Just Got Another $3.1B**
      garryslist.org/posts/cahsr-funding

      Check your account settings: garryslist.org/account

      -Garry
      Founder, garryslist.org
    EMAIL

    html = body_to_html(body, magic_link_urls: magic)

    # Chat link should be a magic link
    assert_includes html, 'garryslist.org/chat</a>', "chat should be a clickable link"
    assert_includes html, "magic_link/T?redirect_to=%2Fchat", "chat should use magic link URL"

    # Account link should be a magic link
    assert_includes html, 'garryslist.org/account</a>', "account should be a clickable link"
    assert_includes html, "magic_link/T?redirect_to=%2Faccount", "account should use magic link URL"

    # Article link should be a regular clickable link
    assert_includes html, 'garryslist.org/posts/cahsr-funding</a>', "article URL should be clickable"

    # Bold should render
    assert_includes html, "<b>CAHSR Just Got Another $3.1B</b>"

    # No bare unlinked garryslist.org URLs should remain
    # (strip out all <a> tags, then check no garryslist.org URLs are left)
    stripped = html.gsub(/<a [^>]*>.*?<\/a>/m, "")
    refute_match %r{garryslist\.org/\w+}, stripped, "all garryslist.org URLs should be linked"
  end
end
