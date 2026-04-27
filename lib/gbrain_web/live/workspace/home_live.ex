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
      <Layout.header current_user={@user} />

      <main class="flex-1 max-w-6xl mx-auto w-full px-6 pt-12 pb-16">
        <div class="flex items-baseline justify-between">
          <h1 class="display text-3xl md:text-4xl tracking-tight">Your brains</h1>
          <.link
            :if={@all_brains != []}
            href={~p"/checkout/brain"}
            class="btn btn-primary btn-sm rounded-full px-4"
          >
            + New brain
          </.link>
        </div>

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

          <ul
            :if={brains != []}
            class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4"
          >
            <li :for={b <- brains}>
              <.brain_card brain={b} org={org} show_org={@multi_org?} />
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
        <.status_indicator status={machine_status(@brain)} />
        <span :if={@show_org} class="opacity-50 truncate ml-3">{@org.name}</span>
      </div>
    </.link>
    """
  end

  attr :status, :atom, required: true

  defp status_indicator(assigns) do
    ~H"""
    <div class="flex items-center gap-2">
      <span class={"inline-block w-1.5 h-1.5 rounded-full " <> status_dot_class(@status)}></span>
      <span class="opacity-70">{status_label(@status)}</span>
    </div>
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

  # ── Helpers ─────────────────────────────────────────────────────

  defp machine_status(%{machine: nil}), do: :no_machine
  defp machine_status(%{machine: %{status: status}}), do: status
  defp machine_status(_), do: :no_machine

  defp status_label(:no_machine), do: "Not yet provisioned"
  defp status_label(:pending), do: "Queued"
  defp status_label(:provisioning), do: "Provisioning"
  defp status_label(:running), do: "Running"
  defp status_label(:degraded), do: "Degraded"
  defp status_label(:stopped), do: "Stopped"
  defp status_label(:destroyed), do: "Destroyed"

  defp status_dot_class(:running), do: "bg-success"
  defp status_dot_class(:provisioning), do: "bg-warning animate-pulse"
  defp status_dot_class(:pending), do: "bg-base-content/40 animate-pulse"
  defp status_dot_class(:degraded), do: "bg-warning"
  defp status_dot_class(:stopped), do: "bg-base-content/40"
  defp status_dot_class(:destroyed), do: "bg-error"
  defp status_dot_class(:no_machine), do: "bg-base-content/30"
end
