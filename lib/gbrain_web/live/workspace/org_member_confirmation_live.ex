defmodule GBrainWeb.Workspace.OrgMemberConfirmationLive do
  @moduledoc """
  Confirm removal of a member from an org.

  Routed at `/workspace/orgs/:org_id/members/:user_id/confirmation`.
  `:click` challenge — removal is reversible (re-invite restores
  access), so we don't burden the admin with a typed-name guard.

  Action: `Orgs.remove_member/2`. The context decides what's allowed
  (can't remove the payor, can't remove the last admin); this LV maps
  those errors to flashes and stays on the page.
  """

  use GBrainWeb, :live_view

  alias GBrain.{Accounts, Orgs}
  import GBrainWeb.ConfirmationComponent

  @impl true
  def mount(%{"org_id" => org_id, "user_id" => user_id}, _session, socket) do
    actor = socket.assigns[:current_user]

    with {:ok, org} <- fetch_org(org_id),
         {:ok, target} <- fetch_user(user_id),
         :ok <- check_admin(org, actor),
         :ok <- check_member(org, target),
         :ok <- check_not_self(actor, target) do
      {:ok,
       socket
       |> assign(:page_title, "Remove #{display_name(target)}?")
       |> assign(:org, org)
       |> assign(:actor, actor)
       |> assign(:target, target)
       |> assign(:confirm_ready?, true)
       |> assign(:confirm_form, build_form())}
    else
      {:error, :no_user} ->
        {:ok, redirect(socket, to: ~p"/")}

      {:error, :not_admin} ->
        {:ok,
         socket
         |> put_flash(:error, "Only org admins can remove members.")
         |> redirect(to: ~p"/workspace/orgs/#{String.to_integer(org_id)}/members")}

      {:error, :not_member} ->
        {:ok,
         socket
         |> put_flash(:error, "That person isn't in this workspace.")
         |> redirect(to: ~p"/workspace/orgs/#{String.to_integer(org_id)}/members")}

      {:error, :self_removal} ->
        {:ok,
         socket
         |> put_flash(:error, "You can't remove yourself this way. Leave the org instead.")
         |> redirect(to: ~p"/workspace/orgs/#{String.to_integer(org_id)}/members")}

      {:error, :not_found} ->
        {:ok,
         socket
         |> put_flash(:error, "Member not found.")
         |> redirect(to: ~p"/workspace")}
    end
  end

  @impl true
  def handle_event("validate", _params, socket), do: {:noreply, socket}

  @impl true
  def handle_event("confirm", %{"confirmation" => %{"answer" => answer}}, socket) do
    %{org: org, target: target} = socket.assigns
    members_path = ~p"/workspace/orgs/#{org.id}/members"

    case answer do
      "yes" ->
        case Orgs.remove_member(org, target) do
          :ok ->
            {:noreply,
             socket
             |> put_flash(:info, "Removed #{display_name(target)}.")
             |> redirect(to: members_path)}

          {:error, :cannot_remove_payor} ->
            {:noreply,
             socket
             |> put_flash(
               :error,
               "Can't remove the workspace's payor. Reassign billing first."
             )
             |> redirect(to: members_path)}

          {:error, :cannot_remove_last_admin} ->
            {:noreply,
             socket
             |> put_flash(:error, "Can't remove the only admin.")
             |> redirect(to: members_path)}

          {:error, :not_a_member} ->
            {:noreply,
             socket
             |> put_flash(:error, "That person isn't in this workspace.")
             |> redirect(to: members_path)}
        end

      _ ->
        {:noreply, redirect(socket, to: members_path)}
    end
  end

  @impl true
  def render(assigns) do
    ~H"""
    <.confirmation
      heading={"Remove #{display_name(@target)}?"}
      subject_label="member"
      subject_name={display_name(@target)}
      consequences={[
        "#{display_name(@target)} loses access to all brains in #{@org.name}.",
        "Their chats and history stay in each harness — only their access is revoked.",
        "They can be re-invited or rejoin via an invitation link later."
      ]}
      tone={:destructive}
      challenge={:click}
      confirm_form={@confirm_form}
      confirm_ready?={@confirm_ready?}
      confirm_label="Remove"
      cancel_label="Keep them"
      cancel_path={~p"/workspace/orgs/#{@org.id}/members"}
    >
      <:body>
        <p>
          You're about to remove someone from this workspace.
        </p>
      </:body>
    </.confirmation>
    """
  end

  defp display_name(user), do: user.name || user.email

  defp fetch_org(id) do
    case Integer.parse(id) do
      {n, ""} ->
        case Orgs.get(n) do
          %Orgs.Org{} = org -> {:ok, org}
          _ -> {:error, :not_found}
        end

      _ ->
        {:error, :not_found}
    end
  end

  defp fetch_user(id) do
    case Integer.parse(id) do
      {n, ""} ->
        case Accounts.get_user(n) do
          %Accounts.User{} = user -> {:ok, user}
          _ -> {:error, :not_found}
        end

      _ ->
        {:error, :not_found}
    end
  end

  defp check_admin(_org, nil), do: {:error, :no_user}
  defp check_admin(org, user), do: if(Orgs.admin?(org, user), do: :ok, else: {:error, :not_admin})

  defp check_member(org, user),
    do: if(Orgs.member?(org, user), do: :ok, else: {:error, :not_member})

  defp check_not_self(actor, target),
    do: if(actor.id == target.id, do: {:error, :self_removal}, else: :ok)

  defp build_form do
    Phoenix.HTML.FormData.to_form(%{"answer" => "yes"}, as: :confirmation)
  end
end
