defmodule GStackWeb.OrgDashboardLive do
  @moduledoc """
  The org's home: brains owned by this org, link to members, link to
  brain creation. V1 brain creation is stubbed — Phase 2 wires it up.
  """

  use GStackWeb, :live_view

  alias GStack.{Brains, Orgs}

  @impl true
  def mount(%{"org_slug" => slug}, _session, socket) do
    user = socket.assigns[:current_user]

    case user && Orgs.get_by_slug(slug) do
      nil ->
        {:ok, redirect_with_flash(socket, "Org not found.", ~p"/")}

      org ->
        if Orgs.member?(org, user) do
          membership = Orgs.membership(org, user)

          {:ok,
           socket
           |> assign(:page_title, org.name)
           |> assign(:org, org)
           |> assign(:role, membership.role)
           |> assign(:brains, Brains.list_for_org(org))}
        else
          {:ok, redirect_with_flash(socket, "You don't have access to that org.", ~p"/")}
        end
    end
  end

  defp redirect_with_flash(socket, message, to) do
    socket
    |> put_flash(:error, message)
    |> redirect(to: to)
  end

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh flex flex-col">
      <header class="max-w-3xl mx-auto w-full px-6 pt-8 flex items-center justify-between">
        <hgroup>
          <h1 class="display text-3xl tracking-tight">{@org.name}</h1>
          <p class="text-sm text-base-content/60">@{@org.slug}</p>
        </hgroup>
        <div class="flex gap-3 text-sm">
          <.link
            navigate={~p"/orgs/#{@org.slug}/members"}
            class="opacity-70 hover:opacity-100"
          >
            Members
          </.link>
        </div>
      </header>

      <main class="flex-1 max-w-3xl mx-auto w-full px-6 pt-12 pb-16">
        <section>
          <div class="flex items-baseline justify-between mb-4">
            <h2 class="display text-xl">Brains</h2>
            <.link
              :if={@role == :admin}
              navigate={~p"/orgs/#{@org.slug}/brains/new"}
              class="btn btn-primary btn-sm rounded-full px-4"
            >
              + New brain
            </.link>
          </div>

          <div
            :if={@brains == []}
            class="rounded-lg border border-base-content/10 p-8 text-center"
          >
            <p class="text-base-content/70">No brains yet.</p>
            <.link
              :if={@role == :admin}
              navigate={~p"/orgs/#{@org.slug}/brains/new"}
              class="mt-3 inline-block text-sm text-primary hover:underline"
            >
              Create your first brain →
            </.link>
          </div>

          <ul :if={@brains != []} class="space-y-2">
            <li
              :for={b <- @brains}
              class="flex items-center justify-between border border-base-content/10 rounded-lg px-4 py-3"
            >
              <div>
                <p class="display">{b.name}</p>
                <p class="text-sm text-base-content/50">@{b.slug}</p>
              </div>
            </li>
          </ul>
        </section>
      </main>
    </div>
    """
  end
end
