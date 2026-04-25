defmodule GStackWeb.Workspace.HomeLive do
  @moduledoc """
  The user's home in the app — shows their brains across every org
  they're a member of. The single landing place after sign-in or after
  finishing a checkout.

  V1 deliberately bare: brain list, click to open. Org context shown
  per brain only when a user has more than one org. No multi-pane
  dashboard, no metrics, no settings — those land on individual
  brains/orgs as we build them.
  """

  use GStackWeb, :live_view

  alias GStack.{Brains, Orgs}
  alias GStackWeb.Workspace.Layout

  @impl true
  def mount(_params, _session, socket) do
    case socket.assigns[:current_user] do
      nil ->
        {:ok,
         socket
         |> put_flash(:error, "Sign in to see your brains.")
         |> redirect(to: ~p"/")}

      user ->
        orgs = Orgs.list_for_user(user)

        brains_by_org =
          orgs
          |> Enum.map(fn %{org: org} -> {org, Brains.list_for_org(org)} end)

        all_brains = brains_by_org |> Enum.flat_map(fn {_, brains} -> brains end)

        {:ok,
         socket
         |> assign(:page_title, "Your brains")
         |> assign(:user, user)
         |> assign(:orgs, orgs)
         |> assign(:brains_by_org, brains_by_org)
         |> assign(:all_brains, all_brains)
         |> assign(:multi_org?, length(orgs) > 1)}
    end
  end

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh flex flex-col">
      <Layout.header current_user={@user} />

      <main class="flex-1 max-w-3xl mx-auto w-full px-6 pt-12 pb-16">
        <h1 class="display text-3xl md:text-4xl tracking-tight">Your brains</h1>

        <div
          :if={@all_brains == []}
          class="mt-10 rounded-lg border border-base-content/10 p-8 text-center"
        >
          <p class="text-base-content/70">No brains yet.</p>
          <.link navigate={~p"/"} class="mt-3 inline-block text-sm text-primary hover:underline">
            Browse abilities to set one up →
          </.link>
        </div>

        <div :for={{org, brains} <- @brains_by_org} class="mt-10">
          <div :if={@multi_org?} class="flex items-baseline gap-3 mb-3">
            <h2 class="display text-lg">{org.name}</h2>
            <.link
              navigate={~p"/workspace/orgs/#{org.id}"}
              class="text-xs opacity-50 hover:opacity-100"
            >
              org →
            </.link>
          </div>

          <ul :if={brains != []} class="space-y-2">
            <li :for={b <- brains}>
              <.link
                navigate={~p"/workspace/brains/#{b.id}"}
                class="block border border-base-content/10 rounded-lg px-4 py-3 hover:border-base-content/40 transition-colors group"
              >
                <p class="display group-hover:text-primary transition-colors">
                  {b.name}
                  <span class="display-italic opacity-0 group-hover:opacity-100 transition-opacity">
                    →
                  </span>
                </p>
                <p :if={@multi_org?} class="text-xs text-base-content/50 mt-1">{org.name}</p>
              </.link>
            </li>
          </ul>
        </div>
      </main>
    </div>
    """
  end
end
