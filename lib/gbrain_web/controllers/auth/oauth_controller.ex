defmodule GBrainWeb.Auth.OAuthController do
  @moduledoc """
  Handles OAuth initiation and callbacks. Every callback is treated as
  a sign-in: a new sign-in for a new (provider, sub), or a token
  refresh for an existing one.

  There is no "link this OAuth identity to my current user" path. Each
  OAuth account is its own user. A device that wants to be signed in as
  two Google accounts ends up with two `sessions` rows in the cookie's
  `:sessions` list and uses the workspace switcher to flip between
  them. See `docs/identity-model.md`.

  The `ability` query param is threaded through so we know where to
  send the user after the OAuth round-trip.
  """

  use GBrainWeb, :controller

  alias GBrain.Accounts
  alias GBrainWeb.Auth.SignupGate

  # Google HTTP module is looked up at runtime so tests can swap in a stub
  # without mocking HTTP. Defaults to the real GBrain.OAuth.Google module.
  defp google, do: Application.get_env(:gbrain, :google_module, GBrain.OAuth.Google)

  # ── Google ────────────────────────────────────────────────────────

  @doc "Redirect the browser to Google's consent screen."
  def google(conn, params) do
    state = random_state()
    ability = params["ability"] || ""
    return_to = sanitize_return_to(params["return_to"])

    conn
    |> put_session(:oauth_state, state)
    |> put_session(:oauth_ability, ability)
    |> put_session(:oauth_return_to, return_to)
    |> redirect(
      external: google().authorize_url(state: state, redirect_uri: google_redirect_uri())
    )
  end

  @doc "Google redirects back here with `?code=...&state=...`."
  def google_callback(conn, %{"code" => code, "state" => state}) do
    saved_state = get_session(conn, :oauth_state)
    ability = get_session(conn, :oauth_ability) || ""
    return_to = get_session(conn, :oauth_return_to)

    cond do
      state != saved_state ->
        conn
        |> clear_oauth_session()
        |> put_flash(:error, "OAuth state mismatch — please try again.")
        |> redirect(to: redirect_back(ability, return_to))

      true ->
        with {:ok, tokens} <- google().exchange_code(code, google_redirect_uri()),
             {:ok, profile} <- google().fetch_profile(tokens.access_token),
             :ok <- check_email_verified(profile) do
          handle_callback(conn, profile, tokens, ability, return_to)
        else
          {:error, :email_not_verified} ->
            conn
            |> clear_oauth_session()
            |> put_flash(
              :error,
              "Your Google account doesn't have a verified email. " <>
                "Verify it with Google and try again."
            )
            |> redirect(to: redirect_back(ability, return_to))

          {:error, reason} ->
            require Logger
            Logger.warning("[oauth] google sign-in exchange/fetch failed: #{inspect(reason)}")

            conn
            |> clear_oauth_session()
            |> put_flash(:error, "Couldn't sign you in with Google. Try again in a moment.")
            |> redirect(to: redirect_back(ability, return_to))
        end
    end
  end

  def google_callback(conn, %{"error" => error}) do
    ability = get_session(conn, :oauth_ability) || ""
    return_to = get_session(conn, :oauth_return_to)

    conn
    |> clear_oauth_session()
    |> put_flash(:error, "Google sign-in was cancelled: #{error}")
    |> redirect(to: redirect_back(ability, return_to))
  end

  # Catch-all for any param shape neither clause above matches: empty
  # params (browser reload after the code was consumed, history
  # navigation), Google sending a non-standard error variant
  # (`error_subtype` without `error`), or anything else. Without this,
  # Phoenix raises ActionClauseError → 500. Bounce back where the
  # session said they came from with a generic flash; nothing in the
  # raw params is trusted to be informative enough to surface.
  def google_callback(conn, _params) do
    ability = get_session(conn, :oauth_ability) || ""
    return_to = get_session(conn, :oauth_return_to)

    conn
    |> clear_oauth_session()
    |> put_flash(:error, "Sign-in didn't complete. Try again.")
    |> redirect(to: redirect_back(ability, return_to))
  end

  # ── Dispatch ──────────────────────────────────────────────────────

  defp handle_callback(conn, profile, tokens, ability, return_to) do
    cond do
      not SignupGate.permit_new_signup?(profile.email) ->
        conn
        |> clear_oauth_session()
        |> redirect(to: ~p"/closed")

      true ->
        do_sign_in(conn, profile, tokens, ability, return_to)
    end
  end

  defp do_sign_in(conn, profile, tokens, ability, return_to) do
    case Accounts.sign_in_with_oauth(:google, profile, tokens) do
      {:ok, user} ->
        # Provider-specific bookkeeping stays here (clearing the OAuth
        # round-trip session keys, stamping setup-session for ability
        # flows). Universal post-auth dispatch — session renewal,
        # user_id, waitlist + default org, name-gate, final redirect —
        # is owned by GBrainWeb.Auth.PostSignIn so it stays identical
        # across providers.
        conn
        |> clear_oauth_session()
        |> maybe_create_setup_session(user, ability)
        |> put_flash(:info, "Connected to Google as #{profile.email}.")
        |> GBrainWeb.Auth.PostSignIn.complete(user, ability: ability, return_to: return_to)

      {:error, _changeset} ->
        conn
        |> clear_oauth_session()
        |> put_flash(:error, "Couldn't sign you in — try again?")
        |> redirect(to: redirect_back(ability, return_to))
    end
  end

  defp check_email_verified(%{email_verified: true, email: e}) when is_binary(e) and e != "",
    do: :ok

  defp check_email_verified(_), do: {:error, :email_not_verified}

  # ── Helpers ───────────────────────────────────────────────────────

  defp clear_oauth_session(conn) do
    conn
    |> delete_session(:oauth_state)
    |> delete_session(:oauth_ability)
    |> delete_session(:oauth_return_to)
  end

  defp google_redirect_uri do
    GBrainWeb.Endpoint.url() <> ~p"/auth/google/callback"
  end

  # return_to wins if set (e.g. /workspace/join/:token); otherwise we
  # land at root. The `ability` param is preserved on the function head
  # for compatibility with callers still threading it, but ability
  # checkout isn't publicly routed today so we ignore it.
  defp redirect_back(_ability, "/" <> _ = return_to), do: return_to
  defp redirect_back(_ability, _), do: ~p"/"

  # Only accept absolute internal paths to avoid open-redirect. Reject
  # protocol-relative ("//evil.com") and any scheme-prefixed value.
  defp sanitize_return_to(nil), do: nil
  defp sanitize_return_to(""), do: nil
  defp sanitize_return_to("//" <> _), do: nil

  defp sanitize_return_to("/" <> _ = path) do
    if String.contains?(path, ":"), do: nil, else: path
  end

  defp sanitize_return_to(_), do: nil

  defp random_state do
    :crypto.strong_rand_bytes(16) |> Base.url_encode64(padding: false)
  end

  defp maybe_create_setup_session(conn, _user, ""), do: conn

  defp maybe_create_setup_session(conn, user, ability_id) do
    Accounts.find_or_create_setup_session(user.id, ability_id)
    conn
  end
end
