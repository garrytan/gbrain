defmodule GBrainWeb.Workspace.OrgBrainsLive do
  @moduledoc """
  Workspace brain *management* page at
  `/workspace/orgs/:id/settings/brains`. Admin-only.

  Distinct from the org dashboard: that page is where you go to
  *use* a brain (each card lands you in chat). This page is where
  you go to *manage* a brain — each card lands you on the brain's
  settings (rename, billing-status, delete).

  Surfaced from the org settings hub via the "Brains" card.
  """

  use GBrainWeb, :live_view

  alias GBrain.{Harnesses, Orgs}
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
         |> redirect(to: ~p"/workspace")}

      not Orgs.member?(org, user) ->
        {:ok,
         socket
         |> put_flash(:error, "You don't have access to that org.")
         |> redirect(to: ~p"/workspace")}

      not Orgs.admin?(org, user) ->
        {:ok,
         socket
         |> put_flash(:error, "Only admins can manage brains.")
         |> redirect(to: ~p"/workspace/orgs/#{org.id}")}

      true ->
        {:ok, assign_state(socket, org, user)}
    end
  end

  defp assign_state(socket, org, user) do
    brains = Harnesses.list_for_org(org)

    socket
    |> assign(:page_title, "Brains — #{org.name}")
    |> assign(:user, user)
    |> assign(:org, org)
    |> assign(:brains, brains)
  end

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh flex flex-col">
      <Layout.header
        current_user={@user}
        current_org={@org}
        current_user_is_admin?={true}
        current_membership={@current_membership}
        other_memberships={@other_memberships}
      />

      <main id="main-content" class="flex-1 max-w-3xl mx-auto w-full px-6 pt-12 pb-16">
        <GBrainWeb.Layouts.flash_group flash={@flash} />

        <nav class="text-sm" aria-label="Breadcrumb">
          <.link
            navigate={~p"/workspace/orgs/#{@org.id}/settings"}
            class="text-base-content/55 hover:text-base-content underline underline-offset-4 decoration-base-content/25 hover:decoration-base-content/60 transition-colors"
          >
            ← Back to {@org.name}
          </.link>
        </nav>

        <h1 class="display text-4xl md:text-5xl tracking-tight mt-6 leading-[1.05]">
          Brains
        </h1>

        <p class="mt-4 text-base text-base-content/65 max-w-prose leading-relaxed">
          Manage each brain in <span class="font-medium">{@org.name}</span>
          —
          rename, check billing, retire. Tap a card to open that brain's settings.
          To chat with a brain instead, head back to the <.link
            navigate={~p"/workspace/orgs/#{@org.id}"}
            class="underline underline-offset-4 decoration-base-content/30 hover:decoration-base-content/60"
          >workspace</.link>.
        </p>

        <ul
          :if={@brains != []}
          class="mt-10 grid grid-cols-1 sm:grid-cols-2 gap-4"
        >
          <li :for={h <- @brains}>
            <.link
              navigate={~p"/workspace/harnesses/#{h.id}/settings"}
              class="group block p-6 rounded-2xl border border-base-content/10 hover:border-base-content/30 hover:bg-base-200/40 transition-all min-h-[44px]"
            >
              <p class="display text-xl tracking-tight truncate group-hover:text-primary transition-colors">
                {h.name}
              </p>
              <p class="text-sm text-base-content/55 mt-1">
                Settings, billing, danger zone.
              </p>
            </.link>
          </li>
        </ul>

        <p :if={@brains == []} class="mt-10 text-base-content/65">
          No brains in this workspace yet. Add one to get started.
        </p>

        <%!-- Add brain ------------------------------------------- --%>
        <div class={if @brains == [], do: "mt-8", else: "mt-10"}>
          <.link
            href={~p"/checkout/harness"}
            class="inline-flex items-center min-h-[44px] text-base hover:text-primary underline underline-offset-4 decoration-base-content/30 hover:decoration-primary/60 transition-colors"
          >
            + Add a brain
          </.link>
          <p class="mt-2 text-sm text-base-content/55 max-w-prose">
            Pick a plan and we'll spin up a new brain in this workspace.
          </p>
        </div>
      </main>
    </div>
    """
  end
end
