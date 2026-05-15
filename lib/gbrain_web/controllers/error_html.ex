defmodule GBrainWeb.ErrorHTML do
  @moduledoc """
  Rendered when Phoenix's `Endpoint` catches an error on an HTML
  request. We hand off to template files in `error_html/` so the
  pages can carry our brand and copy.

  Status messages we render explicitly: 404, 500. Anything else
  falls through to a Phoenix-supplied status line — readable
  enough, and we'll only ever see those if something exotic
  bubbles past the router (e.g. 414 URI too long).
  """
  use GBrainWeb, :html

  embed_templates "error_html/*"

  # Catch-all: any status without a custom template renders the
  # default short status line. Phoenix.Controller.status_message_from_template
  # turns "418.html" → "I'm a teapot", etc.
  def render(template, _assigns) do
    Phoenix.Controller.status_message_from_template(template)
  end
end
