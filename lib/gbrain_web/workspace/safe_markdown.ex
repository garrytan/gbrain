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
    html |> HtmlSanitizeEx.markdown_html() |> Phoenix.HTML.raw()
  rescue
    # Earmark's `as_html/2` only returns `{:ok, ...}` or `{:error, ...}`,
    # but match defensively in case a malformed input triggers a parser
    # exception in a future version. Better to render the markdown as
    # escaped text than to crash a chat message.
    _ -> Phoenix.HTML.html_escape(markdown)
  end
end
