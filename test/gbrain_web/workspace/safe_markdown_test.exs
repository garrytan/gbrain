defmodule GBrainWeb.Workspace.SafeMarkdownTest do
  use ExUnit.Case, async: true

  alias GBrainWeb.Workspace.SafeMarkdown

  defp html(input) do
    {:safe, iodata} = SafeMarkdown.render(input)
    IO.iodata_to_binary(iodata)
  end

  describe "kills XSS vectors that Earmark passes through raw" do
    test "drops <script> tags but keeps the surrounding markdown" do
      assert html("hi\n\n<script>alert(1)</script>\n\nbye") =~ "hi"
      refute html("hi\n\n<script>alert(1)</script>\n\nbye") =~ "<script>"
    end

    test "strips javascript: URLs from <a href>" do
      out = html("[click](javascript:alert(1))")
      refute out =~ "javascript:"
    end

    test "strips javascript: from inline raw anchors too" do
      out = html(~s|<a href="javascript:alert(1)">x</a>|)
      refute out =~ "javascript:"
    end

    test "strips on* event-handler attributes" do
      out = html(~s|<img src=x onerror=alert(1)>|)
      refute out =~ "onerror"
    end

    test "drops data: URLs (image-bomb / phish vector)" do
      out = html(~s|![p](data:text/html,<script>1</script>)|)
      refute out =~ "data:"
    end
  end

  describe "preserves legitimate markdown" do
    test "bold / italic / inline code render normally" do
      out = html("**bold** *em* `code`")
      assert out =~ "<strong>bold</strong>"
      assert out =~ "<em>em</em>"
      assert out =~ ~r|<code[^>]*>code</code>|
    end

    test "https links survive" do
      out = html("[ok](https://example.com)")
      assert out =~ ~s|<a href="https://example.com">ok</a>|
    end

    test "lists, headings, blockquotes work" do
      out = html("# h\n\n- one\n- two\n\n> quote")
      assert out =~ "<h1>h</h1>"
      assert out =~ "<li>one</li>"
      assert out =~ "<blockquote>"
    end
  end

  describe "edge inputs" do
    test "nil → empty" do
      assert SafeMarkdown.render(nil) == {:safe, ""}
    end

    test "blank string → empty" do
      assert SafeMarkdown.render("") == {:safe, ""}
    end
  end
end
