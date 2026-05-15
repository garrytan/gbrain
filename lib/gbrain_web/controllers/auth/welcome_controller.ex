defmodule GBrainWeb.Auth.WelcomeController do
  @moduledoc """
  The "what's your name?" step every signed-in user without a name
  passes through once. Reached only via `GBrainWeb.Auth.PostSignIn`,
  which stashes the original destination in `:post_onboarding_path`
  before redirecting here.

      anon visitor      → /sign-in
      already named     → straight to the stashed destination (or /)
      no name yet       → form
      POST valid        → persist, redirect to stashed destination
      POST blank/over   → re-render with the changeset error
  """

  use GBrainWeb, :controller

  alias GBrain.Accounts
  alias GBrain.Accounts.User

  def show(conn, _params) do
    with_current_user(conn, fn user ->
      if needs_name?(user) do
        render_form(conn, user, User.profile_changeset(user, %{}))
      else
        redirect(conn, to: post_path(conn))
      end
    end)
  end

  def update(conn, params) do
    with_current_user(conn, fn user ->
      attrs = params["user"] || %{}

      case Accounts.update_profile(user, attrs) do
        {:ok, _user} ->
          path = post_path(conn)

          conn
          |> delete_session(:post_onboarding_path)
          |> put_flash(:info, "Welcome.")
          |> redirect(to: path)

        {:error, changeset} ->
          render_form(conn, user, changeset)
      end
    end)
  end

  # ── helpers ──────────────────────────────────────────────────────

  defp with_current_user(conn, fun) do
    case get_session(conn, :user_id) do
      nil ->
        redirect(conn, to: ~p"/sign-in")

      user_id ->
        case Accounts.get_user(user_id) do
          nil ->
            # User row vanished out from under the session — drop the
            # stale cookie and start over.
            conn
            |> configure_session(drop: true)
            |> redirect(to: ~p"/sign-in")

          user ->
            fun.(user)
        end
    end
  end

  defp needs_name?(%User{name: name}), do: is_nil(name) or String.trim(name) == ""

  defp render_form(conn, user, changeset) do
    render(conn, :show, layout: false, user: user, changeset: changeset)
  end

  defp post_path(conn) do
    get_session(conn, :post_onboarding_path) || ~p"/"
  end
end
