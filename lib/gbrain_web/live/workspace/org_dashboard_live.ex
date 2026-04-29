defmodule GBrainWeb.Workspace.OrgDashboardLive do
  @moduledoc """
  Org overview — the landing page for `/workspace/orgs/:org_id`.

  Three cards: Brains, Members, Invitations. Each card is a quiet
  scan target with a count and a click-through to its detail. No
  in-place actions live here — destructive and admin actions belong
  on the detail pages (see Workspace.OrgMembersLive,
  Workspace.OrgInvitationsLive).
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
        is_admin = Orgs.admin?(org, user)

        {:ok,
         socket
         |> assign(:page_title, org.name)
         |> assign(:user, user)
         |> assign(:org, org)
         |> assign(:is_admin, is_admin)
         |> assign(:brain_count, length(Brains.list_for_org(org)))
         |> assign(:member_count, length(Orgs.list_members(org)))
         |> assign(
           :pending_count,
           if(is_admin, do: length(Orgs.list_pending_requests(org)), else: 0)
         )}
    end
  end

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh flex flex-col">
      <Layout.header current_user={@user} current_org={@org} />

      <main class="flex-1 max-w-3xl mx-auto w-full px-6 pt-12 pb-16">
        <p class="text-xs tracking-[0.2em] uppercase opacity-60">Workspace</p>
        <h1 class="display text-4xl tracking-tight">{@org.name}</h1>

        <div class="mt-12 grid grid-cols-1 sm:grid-cols-3 gap-4">
          <.overview_card
            title="Brains"
            count={@brain_count}
            href={~p"/workspace"}
            description={brain_description(@brain_count)}
          />

          <.overview_card
            title="Members"
            count={@member_count}
            href={~p"/workspace/orgs/#{@org.id}/members"}
            description={member_description(@member_count)}
          />

          <.overview_card
            title="Invitations"
            count={if @is_admin, do: @pending_count, else: nil}
            href={~p"/workspace/orgs/#{@org.id}/invitations"}
            description={invitations_description(@is_admin, @pending_count)}
          />
        </div>
      </main>
    </div>
    """
  end

  attr :title, :string, required: true
  attr :count, :any, required: true
  attr :href, :string, required: true
  attr :description, :string, required: true

  defp overview_card(assigns) do
    ~H"""
    <.link
      navigate={@href}
      class="group flex flex-col h-44 p-5 rounded-2xl border border-base-content/10 hover:border-base-content/30 hover:bg-base-200/40 transition-all"
    >
      <p class="text-xs uppercase tracking-wide text-base-content/55">{@title}</p>

      <p :if={is_integer(@count)} class="display text-5xl mt-2 leading-none">
        {@count}
      </p>
      <p :if={is_nil(@count)} class="display text-5xl mt-2 leading-none opacity-30">—</p>

      <p class="mt-auto text-sm text-base-content/55 group-hover:text-base-content/80 transition-colors">
        {@description}
      </p>
    </.link>
    """
  end

  defp brain_description(0), do: "No brains yet."
  defp brain_description(1), do: "Open your brain."
  defp brain_description(_n), do: "Open the brains list."

  defp member_description(1), do: "Just you. Add teammates."
  defp member_description(n), do: "#{n} people in this workspace."

  defp invitations_description(false, _), do: "Admins manage invitations."
  defp invitations_description(true, 0), do: "Get a link to invite people."
  defp invitations_description(true, 1), do: "1 person waiting to join."
  defp invitations_description(true, n), do: "#{n} people waiting to join."
end
