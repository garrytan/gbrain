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

  alias GBrain.{Harnesses, Memories, Orgs}
  alias GBrainWeb.Workspace.Layout

  import GBrainWeb.HarnessComponents, only: [status_pill: 1]
  import GBrainWeb.Workspace.UI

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

      # Two failure modes look identical to the user so we don't leak
      # whether an org with this id actually exists. Same copy, same
      # listing. Render in-place — redirecting away (as we used to)
      # is a silent error: the user clicks a URL and finds themselves
      # somewhere they didn't ask for. Telling them what happened in
      # prose is the move.
      is_nil(org) or not Orgs.member?(org, user) ->
        org_summaries =
          user
          |> Orgs.list_for_user()
          |> Enum.map(fn %{org: o} ->
            %{org: o, brain_count: length(Harnesses.list_for_org(o))}
          end)

        {:ok,
         socket
         |> assign(:mode, :not_found)
         |> assign(:page_title, "Workspace not found")
         |> assign(:user, user)
         |> assign(:org_summaries, org_summaries)}

      true ->
        # Preload :machine on every brain so the cards render derived
        # status without a per-card query. Tens of brains per org is
        # the expected ceiling; revisit if it grows past a screen.
        harnesses =
          org
          |> Harnesses.list_for_org()
          |> Enum.map(&Harnesses.with_runtime/1)

        memories = Memories.list_for_org(org)

        memory_status = Map.new(memories, fn m -> {m.id, Memories.derive_status(m)} end)

        if connected?(socket) do
          Enum.each(memories, fn m ->
            if m.machine_id do
              Phoenix.PubSub.subscribe(GBrain.PubSub, GBrain.Machines.health_topic(m.machine_id))
            end
          end)
        end

        {:ok,
         socket
         |> assign(:mode, :found)
         |> assign(:page_title, org.name)
         |> assign(:user, user)
         |> assign(:org, org)
         |> assign(:is_admin, Orgs.admin?(org, user))
         |> assign(:harnesses, harnesses)
         |> assign(:memories, memories)
         |> assign(:memory_status, memory_status)}
    end
  end

  @impl true
  def handle_info({:health_change, _derived}, socket) do
    # Re-derive every brain's status on any change. Tens of brains is
    # the expected ceiling and the broadcast payload doesn't carry
    # memory_id — refresh-everything is correct + simple.
    memory_status =
      Map.new(socket.assigns.memories, fn m -> {m.id, Memories.derive_status(m)} end)

    {:noreply, assign(socket, :memory_status, memory_status)}
  end

  # ── Render ──────────────────────────────────────────────────────

  @impl true
  def render(%{mode: :not_found} = assigns) do
    ~H"""
    <div class="min-h-dvh flex flex-col">
      <Layout.header current_user={@user} />

      <main id="main-content" class="flex-1 max-w-3xl mx-auto w-full px-6 pt-12 pb-16">
        <.page_header eyebrow="Workspace" title="We couldn't find that workspace">
          <:subtitle>
            Either it doesn't exist or you aren't a member. If you were
            expecting to land somewhere specific, double-check the URL,
            or pick one of the workspaces below.
          </:subtitle>
        </.page_header>

        <%!-- The user's actual orgs, listed inline. Same shape as the
              HomeLive picker so we teach a single affordance for "pick
              a workspace." Inline rather than extracted: this is the
              second copy, not the third. --%>
        <section :if={@org_summaries != []} class="mt-10">
          <h2 class="text-xs tracking-[0.2em] uppercase opacity-60">
            Workspaces you belong to
          </h2>
          <ul class="mt-4 grid grid-cols-1 sm:grid-cols-2 gap-4">
            <li :for={s <- @org_summaries}>
              <.link
                navigate={~p"/workspace/orgs/#{s.org.id}"}
                class="group flex flex-col h-32 p-5 rounded-2xl border border-base-content/10 hover:border-base-content/30 hover:bg-base-200/40 transition-all"
              >
                <p class="display text-xl tracking-tight leading-tight group-hover:text-primary transition-colors break-words">
                  {s.org.name}
                </p>
                <p class="mt-auto text-sm text-base-content/55">
                  <%= cond do %>
                    <% s.brain_count == 0 -> %>
                      No brains yet.
                    <% s.brain_count == 1 -> %>
                      1 brain.
                    <% true -> %>
                      {s.brain_count} brains.
                  <% end %>
                </p>
              </.link>
            </li>
          </ul>
        </section>

        <section
          :if={@org_summaries == []}
          class="mt-10 rounded-lg border border-base-content/10 p-8 max-w-prose"
        >
          <p class="text-base-content/75 leading-relaxed">
            You aren't a member of any workspaces yet. If a teammate
            sent you an invite link, follow it to request access.
            Otherwise, sign in normally creates a personal workspace.
          </p>
          <p class="mt-4">
            <.link
              navigate={~p"/home"}
              class="underline underline-offset-4 decoration-base-content/30 hover:decoration-base-content/70"
            >
              Back to home
            </.link>
          </p>
        </section>
      </main>
    </div>
    """
  end

  def render(assigns) do
    ~H"""
    <div class="min-h-dvh flex flex-col">
      <Layout.header
        current_user={@user}
        current_org={@org}
        current_user_is_admin?={@is_admin}
        on_dashboard?={true}
      />

      <main id="main-content" class="flex-1 max-w-5xl mx-auto w-full px-6 pt-12 pb-16">
        <.page_header eyebrow="Workspace" title={@org.name} />

        <div class="mt-10">
          <h2 class="display text-xl tracking-tight">Agents</h2>
          <ul class="mt-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            <li :for={h <- @harnesses}>
              <.harness_card harness={h} />
            </li>
            <li>
              <.new_harness_tile />
            </li>
          </ul>
        </div>

        <div class="mt-10">
          <h2 class="display text-xl tracking-tight">Brains</h2>
          <ul class="mt-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            <li :for={m <- @memories}>
              <.memory_card memory={m} status={@memory_status[m.id] || :no_machine} />
            </li>
            <li>
              <.new_memory_tile />
            </li>
          </ul>
        </div>
      </main>
    </div>
    """
  end

  # ── Function components ─────────────────────────────────────────

  attr :harness, :map, required: true

  defp harness_card(assigns) do
    ~H"""
    <.link
      navigate={~p"/workspace/harnesses/#{@harness.id}/chat"}
      class="group flex flex-col h-56 p-6 rounded-2xl border border-base-content/10 hover:border-base-content/30 hover:bg-base-200/40 transition-all"
    >
      <div class="flex-1">
        <div class="w-12 h-12 rounded-full bg-primary/15 text-primary flex items-center justify-center display text-xl">
          {String.first(@harness.name)}
        </div>
        <p class="display text-2xl mt-4 leading-tight group-hover:text-primary transition-colors break-words">
          {@harness.name}
        </p>
      </div>
      <div class="flex items-center justify-between text-xs">
        <.status_pill status={Harnesses.derive_status(@harness)} />
      </div>
    </.link>
    """
  end

  attr :memory, :map, required: true
  attr :status, :atom, default: :no_machine

  defp memory_card(assigns) do
    ~H"""
    <.link
      navigate={~p"/workspace/brains/#{@memory.id}"}
      class="group flex flex-col h-56 p-6 rounded-2xl border border-base-content/10 hover:border-base-content/30 hover:bg-base-200/40 transition-all"
    >
      <div class="flex-1">
        <div class="w-12 h-12 rounded-full bg-secondary/15 text-secondary flex items-center justify-center display text-xl">
          {String.first(@memory.name)}
        </div>
        <p class="display text-2xl mt-4 leading-tight group-hover:text-secondary transition-colors break-words">
          {@memory.name}
        </p>
      </div>
      <div class="flex items-center justify-between text-xs">
        <span class="text-base-content/55">Brain · markdown + MCP</span>
        <.status_pill status={@status} />
      </div>
    </.link>
    """
  end

  defp new_harness_tile(assigns) do
    ~H"""
    <.link
      href={~p"/checkout/harness"}
      class="group flex flex-col items-center justify-center text-center h-56 p-6 rounded-2xl border border-dashed border-base-content/15 hover:border-base-content/40 hover:bg-base-200/30 transition-all"
    >
      <div class="w-12 h-12 rounded-full border border-base-content/20 group-hover:border-primary/60 text-base-content/50 group-hover:text-primary flex items-center justify-center text-2xl leading-none transition-colors">
        +
      </div>
      <p class="display text-xl mt-4 text-base-content/65 group-hover:text-base-content transition-colors">
        Launch Agent
      </p>
      <p class="mt-1 text-xs text-base-content/45">
        Pick a plan and spin one up.
      </p>
    </.link>
    """
  end

  defp new_memory_tile(assigns) do
    ~H"""
    <.link
      href={~p"/checkout/brain"}
      class="group flex flex-col items-center justify-center text-center h-56 p-6 rounded-2xl border border-dashed border-base-content/15 hover:border-base-content/40 hover:bg-base-200/30 transition-all"
    >
      <div class="w-12 h-12 rounded-full border border-base-content/20 group-hover:border-secondary/60 text-base-content/50 group-hover:text-secondary flex items-center justify-center text-2xl leading-none transition-colors">
        +
      </div>
      <p class="display text-xl mt-4 text-base-content/65 group-hover:text-base-content transition-colors">
        Launch Brain
      </p>
      <p class="mt-1 text-xs text-base-content/45">
        Markdown + search, plug in any agent over MCP.
      </p>
    </.link>
    """
  end
end
