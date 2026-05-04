defmodule GBrainWeb.Marketing.WaitlistController do
  @moduledoc """
  `/waitlist/status` — where signed-in but unapproved users land
  after the waitlist gate bounces them off any gated route.

  Anonymous users get bounced to `/` (the chameleon landing) since
  there's no per-user status to show.

  Approved users get bounced to `/workspace` since they have no
  reason to sit on the waitlist page.
  """

  use GBrainWeb, :controller

  alias GBrain.Waitlist

  def status(conn, _params) do
    case conn.assigns[:current_user] do
      nil ->
        redirect(conn, to: "/")

      user ->
        cond do
          Waitlist.approved?(user) ->
            redirect(conn, to: "/workspace")

          true ->
            # Self-heal: a signed-in user who somehow has no entry
            # (manual deletion, OAuth race, …) gets one here. Also
            # applies auto-approve patterns — if their email matches,
            # ensure_entry/1 approves on the spot and we re-check.
            case Waitlist.ensure_entry(user) do
              {:ok, %{status: :approved}} ->
                redirect(conn, to: "/workspace")

              {:ok, entry} ->
                render(conn, :status,
                  page_title: "You're on the waitlist",
                  user: user,
                  entry: entry
                )
            end
        end
    end
  end
end
