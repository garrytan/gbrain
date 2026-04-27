defmodule GBrainWeb.Auth.SessionController do
  @moduledoc """
  Session lifecycle for the public scope. Sign-in goes through OAuth
  (`OAuthController`); this controller only handles sign-out.
  """

  use GBrainWeb, :controller

  def sign_out(conn, _params) do
    conn
    |> configure_session(drop: true)
    |> redirect(to: ~p"/")
  end
end
