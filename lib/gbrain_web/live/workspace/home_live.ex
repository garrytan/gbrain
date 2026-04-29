defmodule GBrainWeb.Workspace.HomeLive do
  @moduledoc """
  The user's home in the app — shows their brains across every org
  they're a member of. The single landing place after sign-in or after
  finishing a checkout.

  V1 deliberately bare: brain card grid, click to open. Org context
  shown per brain only when a user has more than one org. No multi-pane
  dashboard, no metrics, no settings — those land on individual
  brains/orgs as we build them.
  """

  use GBrainWeb, :live_view

  alias GBrain.{Brains, Orgs}
  alias GBrainWeb.Workspace.Layout

  import GBrainWeb.BrainComponents, only: [status_pill: 1]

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

        # Preload :machine so the cards can show live status without a
        # per-card query. With ~tens of brains this is fine; revisit if it
        # grows past a screen or two.
        brains_by_org =
          orgs
          |> Enum.map(fn %{org: org} ->
            brains =
              org
              |> Brains.list_for_org()
              |> Enum.map(&Brains.with_runtime/1)

            {org, brains}
          end)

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

  # ── Render ──────────────────────────────────────────────────────

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh flex flex-col">
      <Layout.header current_user={@user} current_org={@current_org} />

      <main class="flex-1 max-w-6xl mx-auto w-full px-6 pt-12 pb-16">
        <h1 class="display text-3xl md:text-4xl tracking-tight">Your brains</h1>

        <.empty_state :if={@all_brains == []} />

        <div :for={{org, brains} <- @brains_by_org} class="mt-10">
          <div :if={@multi_org?} class="flex items-baseline gap-3 mb-4">
            <h2 class="display text-lg">{org.name}</h2>
            <.link
              navigate={~p"/workspace/orgs/#{org.id}"}
              class="text-xs opacity-50 hover:opacity-100"
            >
              org →
            </.link>
          </div>

          <ul class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            <li :for={b <- brains}>
              <.brain_card brain={b} org={org} show_org={@multi_org?} />
            </li>
            <li :if={@all_brains != []}>
              <.new_brain_tile />
            </li>
          </ul>
        </div>
      </main>
    </div>
    """
  end

  # ── Function components ─────────────────────────────────────────

  attr :brain, :map, required: true
  attr :org, :map, required: true
  attr :show_org, :boolean, default: false

  defp brain_card(assigns) do
    ~H"""
    <.link
      navigate={~p"/workspace/brains/#{@brain.id}/chat"}
      class="group flex flex-col h-56 p-6 rounded-2xl border border-base-content/10 hover:border-base-content/30 hover:bg-base-200/40 transition-all"
    >
      <div class="flex-1">
        <div class="w-12 h-12 rounded-full bg-primary/15 text-primary flex items-center justify-center display text-xl">
          {String.first(@brain.name)}
        </div>
        <p class="display text-2xl mt-4 leading-tight group-hover:text-primary transition-colors break-words">
          {@brain.name}
        </p>
      </div>
      <div class="flex items-center justify-between text-xs">
        <.status_pill status={Brains.derive_status(@brain)} />
        <span :if={@show_org} class="opacity-50 truncate ml-3">{@org.name}</span>
      </div>
    </.link>
    """
  end

  defp new_brain_tile(assigns) do
    ~H"""
    <.link
      href={~p"/checkout/brain"}
      class="group flex flex-col items-center justify-center text-center h-56 p-6 rounded-2xl border border-dashed border-base-content/15 hover:border-base-content/40 hover:bg-base-200/30 transition-all"
    >
      <div class="w-12 h-12 rounded-full border border-base-content/20 group-hover:border-primary/60 text-base-content/50 group-hover:text-primary flex items-center justify-center text-2xl leading-none transition-colors">
        +
      </div>
      <p class="display text-xl mt-4 text-base-content/65 group-hover:text-base-content transition-colors">
        New brain
      </p>
      <p class="mt-1 text-xs text-base-content/45">
        Pick a plan and spin one up.
      </p>
    </.link>
    """
  end

  defp empty_state(assigns) do
    ~H"""
    <div class="mt-10 rounded-lg border border-base-content/10 p-10 text-center">
      <p class="display text-xl">Spin up your first brain.</p>
      <p class="mt-2 text-base-content/60">
        A blank one to start; add abilities to it whenever.
      </p>
      <.link
        href={~p"/checkout/brain"}
        class="mt-6 btn btn-primary rounded-full h-12 px-7 inline-flex items-center"
      >
        + New brain
      </.link>
      <p class="mt-4 text-xs text-base-content/40">
        or
        <.link navigate={~p"/"} class="underline hover:text-base-content/70">
          browse abilities
        </.link>
        to start a brain pre-loaded with one
      </p>
    </div>
    """
  end
end
