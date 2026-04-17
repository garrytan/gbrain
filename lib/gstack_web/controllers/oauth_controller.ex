defmodule GStackWeb.OAuthController do
  @moduledoc """
  Handles OAuth initiation and callbacks. Each provider gets two actions:
  an initiate (redirect to the provider) and a callback (exchange code,
  persist user + tokens, redirect back to the setup flow).

  The `ability` query param is threaded through so we know where to send
  the user after the OAuth round-trip.
  """

  use GStackWeb, :controller

  alias GStack.Accounts
  alias GStack.OAuth.Google

  # ── Google ────────────────────────────────────────────────────────

  @doc "Redirect the browser to Google's consent screen."
  def google(conn, params) do
    state = random_state()
    ability = params["ability"] || ""

    conn
    |> put_session(:oauth_state, state)
    |> put_session(:oauth_ability, ability)
    |> redirect(external: Google.authorize_url(state: state, redirect_uri: google_redirect_uri()))
  end

  @doc "Google redirects back here with `?code=...&state=...`."
  def google_callback(conn, %{"code" => code, "state" => state}) do
    saved_state = get_session(conn, :oauth_state)
    ability = get_session(conn, :oauth_ability) || ""

    cond do
      state != saved_state ->
        conn
        |> delete_session(:oauth_state)
        |> put_flash(:error, "OAuth state mismatch — please try again.")
        |> redirect(to: redirect_back(ability))

      true ->
        with {:ok, tokens} <- Google.exchange_code(code, google_redirect_uri()),
             {:ok, profile} <- Google.fetch_profile(tokens.access_token),
             {:ok, user} <- Accounts.find_or_create_from_oauth(:google, profile, tokens) do
          conn
          |> delete_session(:oauth_state)
          |> delete_session(:oauth_ability)
          |> put_session(:user_id, user.id)
          |> maybe_create_setup_session(user, ability)
          |> put_flash(:info, "Connected to Google as #{profile.email}.")
          |> redirect(to: redirect_back(ability))
        else
          {:error, reason} ->
            conn
            |> delete_session(:oauth_state)
            |> put_flash(:error, "Google sign-in failed: #{inspect(reason)}")
            |> redirect(to: redirect_back(ability))
        end
    end
  end

  def google_callback(conn, %{"error" => error}) do
    ability = get_session(conn, :oauth_ability) || ""

    conn
    |> delete_session(:oauth_state)
    |> put_flash(:error, "Google sign-in was cancelled: #{error}")
    |> redirect(to: redirect_back(ability))
  end

  # ── Helpers ───────────────────────────────────────────────────────

  defp google_redirect_uri do
    GStackWeb.Endpoint.url() <> ~p"/auth/google/callback"
  end

  defp redirect_back(""), do: ~p"/"
  defp redirect_back(ability), do: ~p"/abilities/#{ability}/setup"

  defp random_state do
    :crypto.strong_rand_bytes(16) |> Base.url_encode64(padding: false)
  end

  defp maybe_create_setup_session(conn, _user, ""), do: conn

  defp maybe_create_setup_session(conn, user, ability_id) do
    Accounts.find_or_create_setup_session(user.id, ability_id)
    conn
  end
end
