defmodule GBrainWeb.Workspace.SafeMarkdown do
  @moduledoc """
  The one place that turns markdown into HTML for any user-or-agent-
  controlled content surface — chat messages, notes pages, records,
  uploaded files. Earmark renders, then `HtmlSanitizeEx.markdown_html/1`
  strips anything that could XSS the next viewer:

    * `<script>` tags — content kept, tag dropped
    * `javascript:` and `data:` URL schemes on `href` / `src`
    * `on*` attribute event handlers (`onerror`, `onclick`, …)
    * `<iframe>`, `<object>`, `<embed>` and other framing tags

  Earmark *doesn't* sanitize by default — `escape: true` only affects
  certain text contexts, not raw inline HTML in markdown source. The
  CLAUDE.md comment that suggested otherwise was wrong; this module
  is the fix.

  Marketing-side markdown (articles, docs, abilities) renders trusted
  content shipped with the codebase — those paths don't need to flow
  through here, but it's safe to do so.
  """

  @doc "Render markdown to a `{:safe, html}` tuple ready for HEEx `{...}` interpolation."
  @spec render(String.t() | nil) :: Phoenix.HTML.safe()
  def render(nil), do: Phoenix.HTML.raw("")
  def render(""), do: Phoenix.HTML.raw("")

  def render(markdown) when is_binary(markdown) do
    {:ok, html, _} = Earmark.as_html(markdown, compact_output: true)

    html
    |> HtmlSanitizeEx.markdown_html()
    |> wrap_tables_for_scroll()
    |> Phoenix.HTML.raw()
  rescue
    # Earmark's `as_html/2` only returns `{:ok, ...}` or `{:error, ...}`,
    # but match defensively in case a malformed input triggers a parser
    # exception in a future version. Better to render the markdown as
    # escaped text than to crash a chat message.
    _ -> Phoenix.HTML.html_escape(markdown)
  end

  # Wrap every <table>…</table> and <pre>…</pre> in a horizontally-
  # scrollable div so wide content can scroll inside the chat bubble
  # instead of pushing the page sideways on mobile. CSS rule paired
  # in `assets/css/app.css` under `.chat-prose .chat-scroll`.
  #
  # Tables need the wrapper specifically because applying scroll
  # directly to <table> fights the table layout algorithm (cells
  # start wrapping content character-by-character). Pre already has
  # its own `overflow-x: auto` so the wrapper is belt-and-suspenders
  # there — same visual behavior across both wide-content kinds, no
  # special casing per element.
  #
  # Earmark doesn't emit a wrapper around tables or pre and can't be
  # configured to. Wrapping happens after sanitize so the inserted
  # markup isn't re-stripped — `HtmlSanitizeEx.markdown_html/1`'s
  # allow-list would let `<div class="…">` through, but doing it
  # post-sanitize leaves no doubt.
  defp wrap_tables_for_scroll(html) do
    html
    |> String.replace("<table>", ~s|<div class="chat-scroll"><table>|)
    |> String.replace("</table>", "</table></div>")
    |> String.replace("<pre>", ~s|<div class="chat-scroll"><pre>|)
    |> String.replace("</pre>", "</pre></div>")
  end
end
