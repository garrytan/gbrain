defmodule GBrainWeb.Marketing.HomeController do
  @moduledoc """
  The public landing page. Two routes feed it (`/` and `/home`) and
  the controller branches based on:

    * Whether a user is signed in
    * Whether the waitlist gate is active for this target

  ## When the waitlist gate is OFF (post-launch / dev)

    * `GET /`     — anonymous: render the marketing landing.
                    Signed-in: redirect to `/workspace`.
    * `GET /home` — anonymous: redirect to `/` (canonical landing URL).
                    Signed-in: render the marketing landing.

  ## When the waitlist gate is ON (pre-launch / production today)

    * `GET /`     — anonymous: render the bare waitlist landing
                    (one CTA: "Sign in with Google to join"). The
                    full marketing detail is hidden.
                    Signed-in unapproved: redirect to `/waitlist/status`.
                    Signed-in approved (or admin): redirect to `/workspace`.
    * `GET /home` — anonymous: redirect to `/` (no back-door past
                    the bare waitlist landing).
                    Signed-in unapproved: redirect to `/waitlist/status`.
                    Signed-in approved (or admin): render the
                    marketing landing — `/home` is the "show me
                    marketing intentionally" path; approved users
                    have already cleared the gate, so the
                    information-hiding rationale doesn't apply to
                    them.
  """

  use GBrainWeb, :controller

  alias GBrain.{Abilities, Target, Waitlist}
  alias GBrainWeb.Admin.Auth

  def index(conn, _params) do
    user = conn.assigns[:current_user]

    cond do
      (Target.gate?(:waitlist) and user) && passes_waitlist?(user) ->
        redirect(conn, to: "/workspace")

      Target.gate?(:waitlist) and user ->
        redirect(conn, to: "/waitlist/status")

      Target.gate?(:waitlist) ->
        render_waitlist_landing(conn)

      user ->
        redirect(conn, to: "/workspace")

      true ->
        render_landing(conn)
    end
  end

  def home(conn, _params) do
    user = conn.assigns[:current_user]

    cond do
      (Target.gate?(:waitlist) and user) && passes_waitlist?(user) ->
        # Approved users have cleared the gate — `/home` is their
        # explicit "show me marketing" path, not a workspace shortcut.
        render_landing(conn)

      Target.gate?(:waitlist) and user ->
        redirect(conn, to: "/waitlist/status")

      Target.gate?(:waitlist) ->
        # Anonymous + gate up: don't let /home leak the full
        # marketing past the bare waitlist landing.
        redirect(conn, to: "/")

      user ->
        render_landing(conn)

      true ->
        redirect(conn, to: "/")
    end
  end

  defp passes_waitlist?(user), do: Auth.admin?(user) or Waitlist.approved?(user)

  defp render_landing(conn) do
    render(conn, :index,
      ability_groups: Abilities.team_by_category(),
      current_user: conn.assigns[:current_user],
      page_title: "gbrain"
    )
  end

  defp render_waitlist_landing(conn) do
    render(conn, :waitlist_landing,
      current_user: conn.assigns[:current_user],
      page_title: "gbrain — join the waitlist"
    )
  end
end
