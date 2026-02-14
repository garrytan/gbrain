require "test_helper"

class DigestMailerHelperTest < ActionView::TestCase
  include DigestMailerHelper

  test "returns empty string for blank body" do
    assert_equal "", digest_body_to_html(nil)
    assert_equal "", digest_body_to_html("")
  end

  test "converts double newlines to br br" do
    result = digest_body_to_html("Hello\n\nWorld")
    assert_includes result, "Hello<br><br>World"
  end

  test "converts single newlines to br" do
    result = digest_body_to_html("Hello\nWorld")
    assert_includes result, "Hello<br>World"
  end

  test "strips markdown links to plain text" do
    result = digest_body_to_html("[Click here](https://example.com)")
    refute_includes result, '<a href='
    refute_includes result, "example.com"
    assert_includes result, "Click here"
  end

  test "strips markdown link but keeps title text" do
    result = digest_body_to_html("- [Scott Wiener's Big Housing Bill](https://garryslist.org/posts/test)")
    refute_includes result, '<a href='
    assert_includes result, "Scott Wiener&#39;s Big Housing Bill"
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
    assert_includes result, "-Garry"
    assert_includes result, "<br>"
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

  test "does not convert URLs embedded in text as bare URLs" do
    result = digest_body_to_html("Visit https://garryslist.org for more")
    # The URL is not on its own line, so it should NOT be converted by bare URL handler
    refute_includes result, '<a href='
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
    assert_includes result, "Read more"
    refute_includes result, "Read more</a>"
    assert_includes result, "<b>In housing:</b>"
    assert_includes result, "-Garry"
    assert_includes result, "<br>"
  end
end
