defmodule GBrainWeb.Workspace.OrgDashboardLive do
  @moduledoc """
  Per-org dashboard at `/workspace/orgs/:org_id` — the user's primary
  landing surface inside an org.

  Shows the org's brain card grid (formerly the body of `HomeLive`),
  scoped to one org. The header's "Team" link goes to members + invites
  for org admins. Brand link points back to `/home`.

  Auth: signed-in user must be a member of the org. Anyone else gets
  bounced. Same as the previous overview-card version of this page.
  """

  use GBrainWeb, :live_view

  alias GBrain.{Brains, Orgs}
  alias GBrainWeb.Workspace.Layout

  import GBrainWeb.BrainComponents, only: [status_pill: 1]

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

      true ->
        # Preload :machine on every brain so the cards render derived
        # status without a per-card query. Tens of brains per org is
        # the expected ceiling; revisit if it grows past a screen.
        brains =
          org
          |> Brains.list_for_org()
          |> Enum.map(&Brains.with_runtime/1)

        {:ok,
         socket
         |> assign(:page_title, org.name)
         |> assign(:user, user)
         |> assign(:org, org)
         |> assign(:is_admin, Orgs.admin?(org, user))
         |> assign(:brains, brains)}
    end
  end

  # ── Render ──────────────────────────────────────────────────────

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh flex flex-col">
      <Layout.header
        current_user={@user}
        current_org={@org}
        current_user_is_admin?={@is_admin}
        on_dashboard?={true}
      />

      <main class="flex-1 max-w-5xl mx-auto w-full px-6 pt-12 pb-16">
        <p class="text-xs tracking-[0.2em] uppercase opacity-60">Workspace</p>
        <h1 class="display text-3xl md:text-4xl tracking-tight">{@org.name}</h1>

        <.empty_state :if={@brains == []} />

        <div :if={@brains != []} class="mt-10">
          <h2 class="display text-xl tracking-tight">Brains</h2>
          <ul class="mt-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            <li :for={b <- @brains}>
              <.brain_card brain={b} />
            </li>
            <li>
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
        <.link navigate={~p"/home"} class="underline hover:text-base-content/70">
          browse abilities
        </.link>
        to start a brain pre-loaded with one
      </p>
    </div>
    """
  end
end
