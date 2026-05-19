defmodule GBrainWeb.Auth.ClosedController do
  @moduledoc """
  Renders the "doors closed" screen for the `:closed` gate. Reached
  three ways:

    * direct GET `/closed` — bookmarkable; lets the page be linked to
      from outside the app (e.g. from a flash on `/sign-in`).
    * the OAuth callback when `SignupGate.permit_new_signup?/1` denies.
    * the email magic-link request endpoint, same condition.

  The page is intentionally minimal — no form, no nav, no waitlist
  signup. The whole point of the `:closed` gate is "you can't even
  waitlist." If you should have access, ask whoever invited you.
  """

  use GBrainWeb, :controller

  def show(conn, _params) do
    conn
    |> put_layout(false)
    |> put_status(:service_unavailable)
    |> render(:show)
  end
end
