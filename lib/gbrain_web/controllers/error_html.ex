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

  alias GBrain.Accounts
  alias GBrainWeb.Auth.SessionCookie

  embed_templates "error_html/*"

  # Catch-all: any status without a custom template renders the
  # default short status line. Phoenix.Controller.status_message_from_template
  # turns "418.html" → "I'm a teapot", etc.
  def render(template, _assigns) do
    Phoenix.Controller.status_message_from_template(template)
  end

  @doc """
  Other accounts the browser is signed in as, excluding the currently
  active one. Used on the 404 page to suggest "maybe this is gated
  to your other account" — most of our 404s are auth-gate responses
  (admin, workspace, Overton-only) and the user who lands on one
  while signed in as the wrong account just needs a switch link.

  Returns `[{Session, User}]`. Wrapped in `try/rescue` so a DB hiccup
  while rendering an error page can't crash *the error page* — the
  list silently empties out and we show only the sign-in CTA.
  """
  @spec other_accounts(Plug.Conn.t() | nil) :: [
          {GBrain.Accounts.Session.t(), GBrain.Accounts.User.t()}
        ]
  def other_accounts(%Plug.Conn{} = conn) do
    active = SessionCookie.active_id(conn)

    conn
    |> SessionCookie.list()
    |> Enum.reject(&(&1 == active))
    |> Accounts.list_sessions_with_users()
  rescue
    _ -> []
  end

  def other_accounts(_), do: []

  @doc """
  CSRF token for the switcher form on the 404 page. Returns `nil` if
  `Plug.CSRFProtection` hasn't run on this request (which happens for
  early-rejected routes that never reached the `:browser` pipeline) —
  caller should hide the switcher in that case rather than render
  a form that will fail validation.
  """
  @spec csrf_token() :: String.t() | nil
  def csrf_token do
    Plug.CSRFProtection.get_csrf_token()
  rescue
    _ -> nil
  end
end
