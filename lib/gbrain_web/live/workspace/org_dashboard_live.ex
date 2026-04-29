defmodule GBrainWeb.Workspace.OrgDashboardLive do
  @moduledoc """
  Org-specific page: brains, members, pending join requests, invite link.
  Members see brains and member roster. Admins additionally see (and act
  on) pending join requests and the invite link.
  """

  use GBrainWeb, :live_view

  alias GBrain.{Brains, Orgs}
  alias GBrainWeb.Workspace.Layout

  @impl true
  def mount(%{"org_id" => org_id}, _session, socket) do
    user = socket.assigns[:current_user]

    org =
      case Integer.parse(org_id) do
        {id, ""} -> Orgs.get(id)
        _ -> nil
      end

    cond do
      is_nil(user) ->
        {:ok,
         socket
         |> put_flash(:error, "Sign in to view this org.")
         |> redirect(to: ~p"/")}

      is_nil(org) ->
        {:ok,
         socket
         |> put_flash(:error, "Org not found.")
         |> redirect(to: ~p"/")}

      not Orgs.member?(org, user) ->
        {:ok,
         socket
         |> put_flash(:error, "You don't have access to that org.")
         |> redirect(to: ~p"/")}

      true ->
        {:ok, assign_dashboard(socket, org, user)}
    end
  end

  # Authorization for these events is enforced by the Orgs context — every
  # mutating call returns {:error, :unauthorized} when the acting user
  # isn't an admin of the org. The handlers map that to a flash. We do
  # not duplicate the check here; the context is the source of truth.

  @impl true
  def handle_event("rotate-invite-token", _params, socket) do
    %{org: org, user: user} = socket.assigns

    case Orgs.rotate_invite_token(org, user) do
      {:ok, updated} ->
        {:noreply,
         socket
         |> assign_dashboard(updated, user)
         |> put_flash(:info, "New invite link generated.")}

      {:error, :unauthorized} ->
        {:noreply, put_flash(socket, :error, "Admins only.")}

      {:error, _changeset} ->
        {:noreply, put_flash(socket, :error, "Couldn't generate a new link.")}
    end
  end

  def handle_event("approve-request", %{"id" => id}, socket) do
    %{org: org, user: user} = socket.assigns

    with {:ok, request_id} <- parse_id(id),
         %{org_id: oid} = req when oid == org.id <- Orgs.get_join_request(request_id) do
      case Orgs.approve_join_request(req, user) do
        {:ok, _} ->
          {:noreply,
           socket
           |> assign_dashboard(org, user)
           |> put_flash(:info, "Approved #{req.user.email}.")}

        {:error, :unauthorized} ->
          {:noreply, put_flash(socket, :error, "Admins only.")}

        {:error, _} ->
          {:noreply, put_flash(socket, :error, "Couldn't approve that request.")}
      end
    else
      _ -> {:noreply, put_flash(socket, :error, "Request not found.")}
    end
  end

  def handle_event("deny-request", %{"id" => id}, socket) do
    %{org: org, user: user} = socket.assigns

    with {:ok, request_id} <- parse_id(id),
         %{org_id: oid} = req when oid == org.id <- Orgs.get_join_request(request_id) do
      case Orgs.deny_join_request(req, user) do
        {:ok, _} ->
          {:noreply,
           socket
           |> assign_dashboard(org, user)
           |> put_flash(:info, "Denied request from #{req.user.email}.")}

        {:error, :unauthorized} ->
          {:noreply, put_flash(socket, :error, "Admins only.")}

        {:error, _} ->
          {:noreply, put_flash(socket, :error, "Couldn't deny that request.")}
      end
    else
      _ -> {:noreply, put_flash(socket, :error, "Request not found.")}
    end
  end

  defp parse_id(id) when is_binary(id) do
    case Integer.parse(id) do
      {n, ""} when n > 0 -> {:ok, n}
      _ -> :error
    end
  end

  defp parse_id(_), do: :error

  defp assign_dashboard(socket, org, user) do
    is_admin = Orgs.admin?(org, user)

    socket
    |> assign(:page_title, org.name)
    |> assign(:user, user)
    |> assign(:org, org)
    |> assign(:is_admin, is_admin)
    |> assign(:brains, Brains.list_for_org(org))
    |> assign(:members, Orgs.list_members(org))
    |> assign(:pending_requests, if(is_admin, do: Orgs.list_pending_requests(org), else: []))
    |> assign(:invite_url, invite_url(org))
  end

  defp invite_url(%{invite_token: nil}), do: nil

  defp invite_url(%{invite_token: token}) do
    GBrainWeb.Endpoint.url() <> "/workspace/join/#{token}"
  end

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh flex flex-col">
      <Layout.header current_user={@user} />

      <main class="flex-1 max-w-3xl mx-auto w-full px-6 pt-12 pb-16">
        <p class="text-xs tracking-[0.2em] uppercase opacity-60">Workspace</p>
        <h1 class="display text-3xl tracking-tight">{@org.name}</h1>

        <h2 class="display text-xl mt-10 mb-4">Brains</h2>

        <div :if={@brains == []} class="rounded-lg border border-base-content/10 p-8 text-center">
          <p class="text-base-content/70">No brains yet.</p>
          <.link navigate={~p"/"} class="mt-3 inline-block text-sm text-primary hover:underline">
            Browse abilities to set one up →
          </.link>
        </div>

        <ul :if={@brains != []} class="space-y-2">
          <li :for={b <- @brains} class="border border-base-content/10 rounded-lg px-4 py-3">
            <p class="display">{b.name}</p>
          </li>
        </ul>

        <h2 class="display text-xl mt-12 mb-4">Members</h2>

        <ul class="space-y-2">
          <li
            :for={m <- @members}
            class="border border-base-content/10 rounded-lg px-4 py-3 flex items-center justify-between"
          >
            <div>
              <p class="display">{m.user.name || m.user.email}</p>
              <p :if={m.user.name} class="text-sm text-base-content/60">{m.user.email}</p>
            </div>
            <span class="text-xs uppercase tracking-wider opacity-60">{m.role}</span>
          </li>
        </ul>

        <%= if @is_admin do %>
          <h2 class="display text-xl mt-12 mb-4">Pending join requests</h2>

          <div
            :if={@pending_requests == []}
            class="rounded-lg border border-base-content/10 p-6 text-center"
          >
            <p class="text-base-content/70">No requests right now.</p>
          </div>

          <ul :if={@pending_requests != []} class="space-y-2">
            <li
              :for={req <- @pending_requests}
              class="border border-base-content/10 rounded-lg px-4 py-3 flex items-center justify-between gap-4"
            >
              <div class="min-w-0">
                <p class="display truncate">{req.user.name || req.user.email}</p>
                <p :if={req.user.name} class="text-sm text-base-content/60 truncate">
                  {req.user.email}
                </p>
                <p class="text-xs text-base-content/50 mt-1">
                  Requested {Calendar.strftime(req.inserted_at, "%b %-d, %Y")}
                </p>
              </div>
              <div class="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  phx-click="approve-request"
                  phx-value-id={req.id}
                  class="btn btn-primary btn-sm rounded-full"
                >
                  Approve
                </button>
                <button
                  type="button"
                  phx-click="deny-request"
                  phx-value-id={req.id}
                  class="btn btn-ghost btn-sm rounded-full"
                >
                  Deny
                </button>
              </div>
            </li>
          </ul>

          <h2 class="display text-xl mt-12 mb-4">Invite link</h2>

          <div class="rounded-lg border border-base-content/10 p-6">
            <p class="text-sm text-base-content/70">
              Share this link with people you want to add. They'll sign in
              with Google and request to join — you'll see the request here
              to approve.
            </p>

            <%= if @invite_url do %>
              <div class="mt-4 flex items-center gap-2">
                <input
                  type="text"
                  value={@invite_url}
                  readonly
                  class="input input-bordered flex-1 font-mono text-sm"
                />
                <button
                  type="button"
                  phx-click="rotate-invite-token"
                  data-confirm="Generating a new link will deactivate the current one. Continue?"
                  class="btn btn-ghost btn-sm rounded-full"
                >
                  Rotate
                </button>
              </div>
              <p class="mt-3 text-xs text-base-content/50">
                Expires in 30 days. Pending requests already received will stay in your inbox.
              </p>
            <% else %>
              <button
                type="button"
                phx-click="rotate-invite-token"
                class="btn btn-primary btn-sm rounded-full mt-4"
              >
                Generate invite link
              </button>
            <% end %>
          </div>
        <% end %>
      </main>
    </div>
    """
  end
end
