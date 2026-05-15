defmodule GBrainWeb.ErrorHTMLTest do
  use GBrainWeb.ConnCase, async: true

  import Phoenix.Template, only: [render_to_string: 4]

  test "404 renders a branded page with a sign-in hint" do
    html = render_to_string(GBrainWeb.ErrorHTML, "404", "html", [])

    assert html =~ "We couldn't find that page."
    # The user's first-line recovery option is to sign in — the link
    # has to land in the rendered page or the suggestion is hollow.
    assert html =~ ~s|href="/sign-in"|
    assert html =~ "404"
  end

  test "500 renders a branded page" do
    html = render_to_string(GBrainWeb.ErrorHTML, "500", "html", [])

    assert html =~ "Something on our end gave out."
    assert html =~ "500"
  end

  test "unknown status codes fall through to the Phoenix status line" do
    # No 418.html template — should still render readable text.
    # Phoenix.Template HTML-escapes the apostrophe ("I'm" → "I&#39;m").
    assert render_to_string(GBrainWeb.ErrorHTML, "418", "html", []) == "I&#39;m a teapot"
  end
end
