defmodule GBrainWeb.Auth.SessionController do
  @moduledoc """
  Session lifecycle for the public scope. Sign-in goes through OAuth
  (`OAuthController`) or email magic link; this controller only
  handles sign-out.

  V1 sign-out behaviour: drops every signed-in session on the device,
  not just the active one. The cookie is cleared entirely. The
  per-session "leave one workspace but stay signed into the others"
  flow lives on the switcher.
  """

  use GBrainWeb, :controller

  alias GBrainWeb.Auth.SessionCookie

  def sign_out(conn, _params) do
    conn
    |> SessionCookie.sign_out_all()
    |> redirect(to: ~p"/")
  end
end
