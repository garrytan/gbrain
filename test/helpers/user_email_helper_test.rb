require "test_helper"

class UserEmailHelperTest < ActionView::TestCase
  include UserEmailHelper

  # --- body_to_html tests ---

  test "returns empty string for blank body" do
    assert_equal "", body_to_html(nil)
    assert_equal "", body_to_html("")
  end

  test "converts double newlines to br br" do
    result = body_to_html("Hello\n\nWorld")
    assert_includes result, "Hello<br><br>World"
  end

  test "converts single newlines to br" do
    result = body_to_html("Hello\nWorld")
    assert_includes result, "Hello<br>World"
  end

  test "strips markdown links to plain text" do
    result = body_to_html("[Click here](https://example.com)")
    refute_includes result, '<a href='
    refute_includes result, "example.com"
    assert_includes result, "Click here"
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

  # --- body_to_text tests ---

  test "text version strips media tags" do
    result = body_to_text("Before\n{{media:123}}\nAfter")
    refute_includes result, "{{media:"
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
    assert_includes result, "Hello<br><br>World"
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
end
