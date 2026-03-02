require "test_helper"

class InboxConversationQueryTest < ActiveSupport::TestCase
  class TestHelper
    include InboxConversationQuery
    public :convert_markdown_links
  end

  setup do
    @helper = TestHelper.new
  end

  test "converts basic markdown link to anchor tag" do
    input = "[Click here](https://example.com)"
    result = @helper.convert_markdown_links(input)
    assert_equal '<a href="https://example.com" target="_blank" rel="noopener noreferrer">Click here</a>', result
  end

  test "converts multiple links in same string" do
    input = "Visit [Google](https://google.com) or [GitHub](https://github.com)."
    result = @helper.convert_markdown_links(input)
    assert_includes result, 'href="https://google.com"'
    assert_includes result, 'href="https://github.com"'
    assert_includes result, "Visit "
  end

  test "does not match javascript: URLs" do
    input = "[click](javascript:alert('xss'))"
    result = @helper.convert_markdown_links(input)
    assert_equal input, result
  end

  test "does not match data: URLs" do
    input = "[click](data:text/html,<script>alert('xss')</script>)"
    result = @helper.convert_markdown_links(input)
    assert_equal input, result
  end

  test "escapes HTML in link text" do
    input = "[<script>alert('xss')</script>](https://example.com)"
    result = @helper.convert_markdown_links(input)
    assert_includes result, "&lt;script&gt;"
    refute_includes result, "<script>"
  end

  test "escapes HTML in URL" do
    input = "[link](https://example.com/path?a=1&b=2)"
    result = @helper.convert_markdown_links(input)
    assert_includes result, "a=1&amp;b=2"
  end

  test "plain text without links unchanged" do
    input = "Just plain text."
    assert_equal input, @helper.convert_markdown_links(input)
  end

  test "handles http:// URLs" do
    input = "[link](http://example.com)"
    result = @helper.convert_markdown_links(input)
    assert_includes result, 'href="http://example.com"'
  end
end
