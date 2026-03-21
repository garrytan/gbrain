require "test_helper"

class DigestMailerHelperTest < ActionView::TestCase
  include DigestMailerHelper

  test "returns empty string for blank body" do
    assert_equal "", digest_body_to_html(nil)
    assert_equal "", digest_body_to_html("")
  end

  test "converts double newlines to Gmail div format with blank line" do
    result = digest_body_to_html("Hello\n\nWorld")
    assert_includes result, "Hello"
    assert_includes result, "<div><br></div>"
    assert_includes result, "<div>World</div>"
  end

  test "converts single newlines to Gmail div format" do
    result = digest_body_to_html("Hello\nWorld")
    assert_includes result, "Hello"
    assert_includes result, "<div>World</div>"
    refute_includes result, "<br><br>"
  end

  test "strips markdown links to plain text" do
    result = digest_body_to_html("[Click here](https://example.com)")
    refute_includes result, '<a href='
    refute_includes result, "example.com"
    assert_includes result, "Click here"
  end

  test "converts article markdown link to titled anchor tag" do
    result = digest_body_to_html("- [Scott Wiener's Big Housing Bill](https://garryslist.org/posts/test)")
    assert_includes result, '<a href='
    assert_includes result, "Scott Wiener&#39;s Big Housing Bill</a>"
  end

  test "resolves media embeds" do
    media = ContentMedia.first
    skip "No content media in test DB" unless media
    result = digest_body_to_html("Before\n{{media:#{media.id}}}\nAfter")
    assert_includes result, "<img"
    assert_includes result, 'width="350"'
  end

  test "silently drops missing media embeds" do
    result = digest_body_to_html("Before\n{{media:999999}}\nAfter")
    refute_includes result, "{{media:"
    assert_includes result, "Before"
    assert_includes result, "After"
  end

  test "strips unexpected HTML tags" do
    result = digest_body_to_html("<script>alert('xss')</script>Hello")
    refute_includes result, "<script>"
    assert_includes result, "Hello"
  end

  test "preserves img tags from sanitization" do
    result = digest_body_to_html('<img src="https://example.com/img.jpg" width="350">Hi')
    assert_includes result, "<img"
    assert_includes result, "Hi"
  end

  test "strips dangerous attributes" do
    result = digest_body_to_html('<img src="https://example.com/img.jpg" onerror="alert(1)">')
    refute_includes result, "onerror"
  end

  test "handles body with no special notation" do
    body = "Hi Mike - just a plain email.\n\n-Garry"
    result = digest_body_to_html(body)
    assert_includes result, "Hi Mike"
    assert_includes result, "<div>-Garry</div>"
  end

  test "handles invalid URIs in links gracefully" do
    result = digest_body_to_html("[Test](not a valid url)")
    assert_includes result, "Test"
  end

  test "strips em dashes and replaces with commas" do
    result = digest_body_to_html("What you shared about your grandma — that's everything")
    refute_includes result, "—"
    assert_includes result, "grandma, that"
  end

  test "strips em dashes without spaces too" do
    result = digest_body_to_html("the fact she can't walk—that's the reason")
    refute_includes result, "—"
    assert_includes result, "walk, that"
  end

  test "converts bold notation to b tags" do
    result = digest_body_to_html("**In California politics:**")
    assert_includes result, "<b>In California politics:</b>"
  end

  test "converts multiple bold sections" do
    result = digest_body_to_html("**Housing:**\nstuff\n\n**Safety:**\nmore stuff")
    assert_includes result, "<b>Housing:</b>"
    assert_includes result, "<b>Safety:</b>"
  end

  test "converts underline notation to u tags" do
    result = digest_body_to_html("__On housing__")
    assert_includes result, "<u>On housing</u>"
    refute_includes result, "__"
  end

  test "converts multiple underline sections" do
    result = digest_body_to_html("__On housing__\nstuff\n\n__On safety__\nmore stuff")
    assert_includes result, "<u>On housing</u>"
    assert_includes result, "<u>On safety</u>"
  end

  test "text version strips underline markers" do
    result = digest_body_to_text("__On housing__")
    refute_includes result, "__"
    assert_includes result, "On housing"
  end

  test "converts bare URLs to clickable links at normal size" do
    result = digest_body_to_html("Check this out:\nhttps://garryslist.org/posts/test\nCool right?")
    assert_includes result, '<a href='
    assert_includes result, "garryslist.org/posts/test"
    refute_includes result, 'font-size: 12px'
  end

  test "bare URLs get UTM params" do
    result = digest_body_to_html("https://garryslist.org/posts/test")
    assert_includes result, "utm_source=digest"
    assert_includes result, "utm_medium=email"
  end

  test "converts inline URLs to clickable links" do
    result = digest_body_to_html("Visit https://garryslist.org for more")
    # Inline URLs are wrapped by convert_inline_urls (not bare URL handler)
    assert_includes result, '<a href='
    assert_includes result, "garryslist.org"
    assert_includes result, "utm_source=digest"
  end

  test "resolve_media_embeds uses tight margin" do
    media = ContentMedia.first
    skip "No content media in test DB" unless media
    result = digest_body_to_html("{{media:#{media.id}}}")
    assert_includes result, "margin: 4px 0 2px 0;"
    refute_includes result, "margin: 8px 0;"
  end

  test "no extra blank lines after img tags" do
    media = ContentMedia.first
    skip "No content media in test DB" unless media
    result = digest_body_to_html("{{media:#{media.id}}}\n\nSome text")
    # The blank line after the img should be stripped to a single newline (→ single <br>)
    refute_includes result, '4px 0 2px 0;"><br><br>'
  end

  test "inline URL not double-wrapped when already a bare URL link" do
    # Bare URL on its own line gets wrapped first, then convert_inline_urls should skip it
    body = "Check this:\nhttps://garryslist.org/posts/test\nNice"
    result = digest_body_to_html(body)
    # Should have exactly one <a> tag for this URL, not nested
    assert_equal 1, result.scan("garryslist.org/posts/test</a>").count
  end

  test "inline URL preserves surrounding text" do
    result = digest_body_to_html("PS - update your prefs: https://garryslist.org/account ok?")
    assert_includes result, "PS"
    assert_includes result, '<a href='
    assert_includes result, "garryslist.org/account"
    assert_includes result, "ok?"
  end

  test "inline URL conversion does not mangle img src attributes" do
    # Regression: convert_inline_urls was wrapping the CDN URL inside <img src="...">
    # in an <a> tag, destroying the image tag entirely.
    html_with_img = '<img src="https://dm2nowkhw0ff4.cloudfront.net/uploads/abc123" width="350" style="max-width: 100%; height: auto; display: block; margin: 4px 0 2px 0;">'
    body = "Check this out:\n#{html_with_img}\nSome text after"
    result = digest_body_to_html(body)
    # The img tag should survive intact — src URL must NOT be wrapped in <a>
    assert_includes result, 'src="https://dm2nowkhw0ff4.cloudfront.net/uploads/abc123"'
    refute_includes result, 'src="<a'
  end

  test "inline URLs next to img tags still get linked" do
    body = "Visit https://garryslist.org/posts/test and see\n" \
           '<img src="https://cdn.example.com/photo.jpg" width="350">' \
           "\nMore at https://garryslist.org/posts/other"
    result = digest_body_to_html(body)
    # Both standalone URLs should become links
    assert_includes result, 'href="https://garryslist.org/posts/test'
    assert_includes result, 'href="https://garryslist.org/posts/other'
    # But the img src should remain untouched
    assert_includes result, 'src="https://cdn.example.com/photo.jpg"'
    refute_includes result, 'src="<a'
  end

  # --- magic link injection tests ---

  test "magic link replaces garryslist.org/apply with pretty display text" do
    magic = { apply: "http://localhost:3179/auth/magic_link/TOKEN?redirect_to=%2Fapply", account: "http://localhost:3179/auth/magic_link/TOKEN?redirect_to=%2Faccount" }
    result = digest_body_to_html("Finish your application: https://garryslist.org/apply", magic_link_urls: magic)
    assert_includes result, 'garryslist.org/apply</a>'
    assert_includes result, "magic_link/TOKEN"
    refute_includes result, "https://garryslist.org/apply"
  end

  test "magic link replaces garryslist.org/account with pretty display text" do
    magic = { apply: "http://localhost:3179/auth/magic_link/TOKEN?redirect_to=%2Fapply", account: "http://localhost:3179/auth/magic_link/TOKEN?redirect_to=%2Faccount" }
    result = digest_body_to_html("Change email frequency: https://garryslist.org/account", magic_link_urls: magic)
    assert_includes result, 'garryslist.org/account</a>'
    assert_includes result, "magic_link/TOKEN"
    refute_includes result, "https://garryslist.org/account"
  end

  test "magic link not double-wrapped by inline URL converter" do
    magic = { apply: "http://localhost:3179/auth/magic_link/TOKEN?redirect_to=%2Fapply", account: "http://localhost:3179/auth/magic_link/TOKEN?redirect_to=%2Faccount" }
    result = digest_body_to_html("PS: https://garryslist.org/account to manage", magic_link_urls: magic)
    assert_equal 1, result.scan("garryslist.org/account</a>").count
  end

  test "text version replaces URLs with magic links" do
    magic = { apply: "http://localhost:3179/auth/magic_link/TOKEN?redirect_to=%2Fapply", account: "http://localhost:3179/auth/magic_link/TOKEN?redirect_to=%2Faccount" }
    result = digest_body_to_text("Finish: https://garryslist.org/apply\nManage: https://garryslist.org/account", magic_link_urls: magic)
    assert_includes result, "magic_link/TOKEN?redirect_to=%2Fapply"
    assert_includes result, "magic_link/TOKEN?redirect_to=%2Faccount"
    refute_includes result, "garryslist.org/apply"
    refute_includes result, "garryslist.org/account"
  end

  # --- digest_body_to_text tests ---

  test "text version strips media tags" do
    result = digest_body_to_text("Before\n{{media:123}}\nAfter")
    refute_includes result, "{{media:"
    assert_includes result, "Before"
    assert_includes result, "After"
  end

  test "text version strips media tags with trailing newline" do
    result = digest_body_to_text("Hi Mike\n\n{{media:456}}\n[Read more](https://example.com)")
    refute_includes result, "{{media:"
    assert_includes result, "Hi Mike"
    assert_includes result, "[Read more](https://example.com)"
  end

  test "text version strips bold markers" do
    result = digest_body_to_text("**In California politics:**")
    refute_includes result, "**"
    assert_includes result, "In California politics:"
  end

  test "text version strips em dashes" do
    result = digest_body_to_text("grandma — that's everything")
    refute_includes result, "—"
    assert_includes result, "grandma, that"
  end

  test "text version preserves markdown links as-is" do
    result = digest_body_to_text("[Click here](https://example.com)")
    assert_includes result, "[Click here](https://example.com)"
  end

  test "text version returns empty string for blank body" do
    assert_equal "", digest_body_to_text(nil)
    assert_equal "", digest_body_to_text("")
  end

  # --- full pipeline tests ---

  test "full pipeline: media + links + bold + bare URLs + newlines" do
    body = "Hi Mike\n\n{{media:999999}}\n[Read more](https://garryslist.org/posts/1)\nhttps://garryslist.org/posts/1\n\n**In housing:**\n- [Title](https://garryslist.org/posts/2)\n\n-Garry"
    result = digest_body_to_html(body)
    assert_includes result, "Hi Mike"
    # Article markdown links become titled anchor tags
    assert_includes result, "Read more</a>"
    assert_includes result, "Title</a>"
    # Bare URL after markdown link is removed (not shown as duplicate)
    refute_match %r{>https://garryslist\.org/posts/1</a>}, result
    assert_includes result, "<b>In housing:</b>"
    assert_includes result, "<div>-Garry</div>"
  end
end
