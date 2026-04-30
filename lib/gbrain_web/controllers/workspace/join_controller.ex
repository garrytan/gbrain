defmodule GBrainWeb.Workspace.JoinController do
  @moduledoc """
  The "request to join a workspace" page, reached via an org's invite
  link: `/workspace/join/:token`.

    * Anonymous → kick to Google OAuth, return back here
    * Already a member → redirect to the org dashboard
    * Has a pending request → show "request pending" status
    * Otherwise → show a "Request to join {OrgName}" button (or
      "Join {OrgName}" when the org has auto-approve invites turned on)

  POST routes through `Orgs.join_via_invite/2`. With the auto-approve
  flag on, the user becomes a member immediately and lands on the org
  dashboard; otherwise a join request is recorded and an admin
  approves it from the invitations page.
  """

  use GBrainWeb, :controller

  alias GBrain.Orgs

  def show(conn, %{"token" => token}) do
    user = conn.assigns[:current_user]
    org = Orgs.find_by_invite_token(token)

    cond do
      is_nil(org) ->
        conn
        |> put_flash(:error, "That invite link is invalid or has expired.")
        |> redirect(to: ~p"/")

      is_nil(user) ->
        # Anonymous: bounce to Google OAuth with a return-to back here.
        redirect(conn, to: ~p"/auth/google?return_to=#{join_path(token)}")

      Orgs.member?(org, user) ->
        conn
        |> put_flash(:info, "You're already a member of #{org.name}.")
        |> redirect(to: ~p"/workspace/orgs/#{org.id}")

      true ->
        pending = pending_request_for(org, user)

        render(conn, :show,
          org: org,
          token: token,
          pending: pending,
          page_title: "Join #{org.name}"
        )
    end
  end

  def create(conn, %{"token" => token}) do
    user = conn.assigns[:current_user]
    org = Orgs.find_by_invite_token(token)

    cond do
      is_nil(org) ->
        conn
        |> put_flash(:error, "That invite link is invalid or has expired.")
        |> redirect(to: ~p"/")

      is_nil(user) ->
        redirect(conn, to: ~p"/auth/google?return_to=#{join_path(token)}")

      true ->
        case Orgs.join_via_invite(org, user) do
          {:ok, :approved, _membership} ->
            conn
            |> put_flash(:info, "You're in — welcome to #{org.name}.")
            |> redirect(to: ~p"/workspace/orgs/#{org.id}")

          {:ok, :pending, _request} ->
            conn
            |> put_flash(:info, "Request sent — an admin will review it soon.")
            |> redirect(to: ~p"/workspace/join/#{token}")

          {:already_member, _} ->
            redirect(conn, to: ~p"/workspace/orgs/#{org.id}")

          {:error, _changeset} ->
            conn
            |> put_flash(:error, "Couldn't process your request — try again?")
            |> redirect(to: ~p"/workspace/join/#{token}")
        end
    end
  end

  defp pending_request_for(org, user) do
    org
    |> Orgs.list_pending_requests()
    |> Enum.find(&(&1.user_id == user.id))
  end

  defp join_path(token), do: "/workspace/join/#{token}"
end
