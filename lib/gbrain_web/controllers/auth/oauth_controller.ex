defmodule GBrainWeb.Auth.OAuthController do
  @moduledoc """
  Handles OAuth initiation and callbacks. Two modes, chosen at initiate time
  and stashed in the session:

    * `"sign_in"` — default. Not signed in → create/find user and identity.
    * `"link"`    — already signed in + `?link=true` → attach new identity
                    to current user. Refuses to move identities between users.

  A signed-in user hitting plain `/auth/google` (no `?link=true`) gets a
  re-auth on their current user — tokens refreshed, no account switch.

  The `ability` query param is threaded through so we know where to send
  the user after the OAuth round-trip.
  """

  use GBrainWeb, :controller

  alias GBrain.{Accounts, Orgs}

  # Google HTTP module is looked up at runtime so tests can swap in a stub
  # without mocking HTTP. Defaults to the real GBrain.OAuth.Google module.
  defp google, do: Application.get_env(:gbrain, :google_module, GBrain.OAuth.Google)

  # ── Google ────────────────────────────────────────────────────────

  @doc "Redirect the browser to Google's consent screen."
  def google(conn, params) do
    state = random_state()
    ability = params["ability"] || ""
    intent = oauth_intent(conn, params)
    return_to = sanitize_return_to(params["return_to"])

    conn
    |> put_session(:oauth_state, state)
    |> put_session(:oauth_ability, ability)
    |> put_session(:oauth_intent, intent)
    |> put_session(:oauth_return_to, return_to)
    |> redirect(
      external: google().authorize_url(state: state, redirect_uri: google_redirect_uri())
    )
  end

  @doc "Google redirects back here with `?code=...&state=...`."
  def google_callback(conn, %{"code" => code, "state" => state}) do
    saved_state = get_session(conn, :oauth_state)
    ability = get_session(conn, :oauth_ability) || ""
    intent = get_session(conn, :oauth_intent) || "sign_in"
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
          handle_callback(conn, intent, profile, tokens, ability, return_to)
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

  defp handle_callback(conn, "link", profile, tokens, ability, return_to) do
    case Accounts.get_user(get_session(conn, :user_id)) do
      nil ->
        # Session says link but we lost the user (cookie expired, user deleted).
        # Refuse instead of silently creating a new account — the user's intent
        # was to link, not to sign up again.
        conn
        |> clear_oauth_session()
        |> delete_session(:user_id)
        |> put_flash(
          :error,
          "Your session expired. Please sign in again, then add another account."
        )
        |> redirect(to: redirect_back(ability, return_to))

      user ->
        case Accounts.link_oauth_identity(user, :google, profile, tokens) do
          {:ok, _identity} ->
            conn
            |> clear_oauth_session()
            |> put_flash(:info, "Connected #{profile.email} to your account.")
            |> redirect(to: redirect_back_linked(ability))

          {:error, :already_linked} ->
            conn
            |> clear_oauth_session()
            |> put_flash(
              :error,
              "#{profile.email} is already connected to another GBrain account."
            )
            |> redirect(to: redirect_back_linked(ability))

          {:error, _changeset} ->
            conn
            |> clear_oauth_session()
            |> put_flash(:error, "Couldn't link that account — try again?")
            |> redirect(to: redirect_back_linked(ability))
        end
    end
  end

  defp handle_callback(conn, _sign_in, profile, tokens, ability, return_to) do
    case Accounts.sign_in_with_oauth(:google, profile, tokens) do
      {:ok, user} ->
        # Sign the user in first so a hiccup creating the workspace doesn't
        # discard a successful OAuth — they keep their session and we recover
        # the org on the next page load via Plugs.CurrentOrg + ensure_default_for.
        conn = put_session(conn, :user_id, user.id)

        # Idempotently ensure a waitlist entry exists for this user
        # and apply any auto-approve policy (e.g. *@overton.xyz).
        # The waitlist gate (when active) consults the resulting
        # status on every gated request; off-launch this is a cheap
        # insert/lookup with no observable effect.
        #
        # Best-effort: a transient {:error, _} (e.g., concurrent insert
        # losing the unique-index race) shouldn't 500 a successful auth.
        # The /waitlist/status page self-heals on next visit if needed.
        case GBrain.Waitlist.ensure_entry(user) do
          {:ok, _} -> :ok
          {:error, _} -> :ok
        end

        # Domain-based auto-join: first user from a work domain creates an
        # org tagged with that domain; subsequent sign-ins from the same
        # domain auto-join it as members. Public emails get personal orgs.
        case Orgs.ensure_default_for(user) do
          {:ok, _org} ->
            :ok

          {:error, changeset} ->
            require Logger

            Logger.warning(
              "Orgs.ensure_default_for failed for user_id=#{user.id}: #{inspect(changeset.errors)}"
            )
        end

        conn
        |> clear_oauth_session()
        |> maybe_create_setup_session(user, ability)
        |> put_flash(:info, "Connected to Google as #{profile.email}.")
        |> redirect(to: redirect_back(ability, return_to))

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

  # D1=B: a signed-in user hitting /auth/google (with or without ?link=true)
  # always takes the link path — either new identity or token refresh on
  # their existing one. Never silently switches accounts.
  defp oauth_intent(conn, _params) do
    if get_session(conn, :user_id), do: "link", else: "sign_in"
  end

  defp clear_oauth_session(conn) do
    conn
    |> delete_session(:oauth_state)
    |> delete_session(:oauth_ability)
    |> delete_session(:oauth_intent)
    |> delete_session(:oauth_return_to)
  end

  defp google_redirect_uri do
    GBrainWeb.Endpoint.url() <> ~p"/auth/google/callback"
  end

  # return_to wins if set (e.g. /workspace/join/:token); ability flow is
  # the legacy default; root is the final fallback.
  defp redirect_back(ability, return_to)
  defp redirect_back(_ability, "/" <> _ = return_to), do: return_to
  defp redirect_back("", _), do: ~p"/"
  defp redirect_back(ability, _), do: ~p"/checkout/abilities/#{ability}"

  # Only accept absolute internal paths to avoid open-redirect. Reject
  # protocol-relative ("//evil.com") and any scheme-prefixed value.
  defp sanitize_return_to(nil), do: nil
  defp sanitize_return_to(""), do: nil
  defp sanitize_return_to("//" <> _), do: nil

  defp sanitize_return_to("/" <> _ = path) do
    if String.contains?(path, ":"), do: nil, else: path
  end

  defp sanitize_return_to(_), do: nil

  # After a link, bring the user to /account so they can see the new Gmail
  # land in the list (unless they came from an ability flow, in which case
  # continue straight to checkout).
  defp redirect_back_linked(""), do: ~p"/workspace/account"
  defp redirect_back_linked(ability), do: ~p"/checkout/abilities/#{ability}"

  defp random_state do
    :crypto.strong_rand_bytes(16) |> Base.url_encode64(padding: false)
  end

  defp maybe_create_setup_session(conn, _user, ""), do: conn

  defp maybe_create_setup_session(conn, user, ability_id) do
    Accounts.find_or_create_setup_session(user.id, ability_id)
    conn
  end
end
