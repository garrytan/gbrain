defmodule GBrainWeb.Workspace.JoinController do
  @moduledoc """
  The "request to join a workspace" page, reached via an org's invite
  link: `/workspace/join/:token`.

    * Anonymous → kick to Google OAuth, return back here
    * Already a member → redirect to the org dashboard
    * Has a pending request → show "request pending" status
    * Otherwise → show a join button. Copy depends on whether the
      visitor's email matches the link's `auto_approve_domain`:
        * matches → "Join {OrgName}" (skips the approval gate)
        * doesn't → "Request to join {OrgName}" (admin will review)

  POST routes through `Orgs.join_via_invite/2`. The link itself
  (resolved from the token) carries the auto-approve setting, so the
  controller doesn't need to know how the decision is made — it
  just calls and renders the result.
  """

  use GBrainWeb, :controller

  alias GBrain.Orgs

  def show(conn, %{"token" => token}) do
    user = conn.assigns[:current_user]
    link = Orgs.find_by_invite_token(token)

    cond do
      is_nil(link) ->
        conn
        |> put_flash(:error, "That invitation link is invalid or has expired.")
        |> redirect(to: ~p"/")

      is_nil(user) ->
        # Anonymous: bounce to the canonical /sign-in page with a
        # return-to back here.
        redirect(conn, to: ~p"/sign-in?return_to=#{join_path(token)}")

      Orgs.member?(link.org, user) ->
        conn
        |> put_flash(:info, "You're already a member of #{link.org.name}.")
        |> redirect(to: ~p"/workspace/orgs/#{link.org.id}")

      true ->
        pending = pending_request_for(link.org, user)

        render(conn, :show,
          org: link.org,
          link: link,
          token: token,
          pending: pending,
          auto_approve?: domain_match?(link.auto_approve_domain, user.email),
          page_title: "Join #{link.org.name}"
        )
    end
  end

  def create(conn, %{"token" => token}) do
    user = conn.assigns[:current_user]
    link = Orgs.find_by_invite_token(token)

    cond do
      is_nil(link) ->
        conn
        |> put_flash(:error, "That invitation link is invalid or has expired.")
        |> redirect(to: ~p"/")

      is_nil(user) ->
        redirect(conn, to: ~p"/sign-in?return_to=#{join_path(token)}")

      true ->
        case Orgs.join_via_invite(link, user) do
          {:ok, :approved, _membership} ->
            conn
            |> put_flash(:info, "You're in — welcome to #{link.org.name}.")
            |> redirect(to: ~p"/workspace/orgs/#{link.org.id}")

          {:ok, :pending, _request} ->
            conn
            |> put_flash(:info, "Request sent — an admin will review it soon.")
            |> redirect(to: ~p"/workspace/join/#{token}")

          {:already_member, _} ->
            redirect(conn, to: ~p"/workspace/orgs/#{link.org.id}")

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

  defp domain_match?(nil, _email), do: false
  defp domain_match?(_domain, nil), do: false

  defp domain_match?(domain, email) when is_binary(domain) and is_binary(email) do
    case String.split(email, "@", parts: 2) do
      [_, user_domain] -> String.downcase(user_domain) == String.downcase(domain)
      _ -> false
    end
  end

  defp join_path(token), do: "/workspace/join/#{token}"
end
