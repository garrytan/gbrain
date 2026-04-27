defmodule GBrainWeb.Workspace.BrainSkillsLive do
  @moduledoc """
  Skills inventory for a brain — a read-only view of every skill the
  brain knows about (bundled or installed), with eligibility/disabled
  signals so the user can see what's actually wired up vs. what's
  there but inert (missing requirements, disabled, etc.).

  Data comes from `Brains.list_skills/1`, which speaks to the openclaw
  gateway's `skills.status` method over WS. Read once at mount; the
  user can hit Refresh to re-query. (No live updates — skill state
  changes on config writes, not in real time.)
  """

  use GBrainWeb, :live_view

  alias GBrain.{Brains, Orgs}
  alias GBrain.Brains.Brain
  import GBrainWeb.Workspace.BrainSidebar.Components

  @impl true
  def mount(%{"brain_id" => brain_id}, _session, socket) do
    user = socket.assigns[:current_user]

    brain =
      case Integer.parse(brain_id) do
        {id, ""} -> Brains.get(id)
        _ -> nil
      end

    cond do
      is_nil(user) ->
        {:ok,
         socket
         |> put_flash(:error, "Sign in to view this brain.")
         |> redirect(to: ~p"/")}

      is_nil(brain) ->
        {:ok,
         socket
         |> put_flash(:error, "Brain not found.")
         |> redirect(to: ~p"/workspace")}

      true ->
        org = Orgs.get(brain.org_id)

        cond do
          is_nil(org) or not Orgs.member?(org, user) ->
            {:ok,
             socket
             |> put_flash(:error, "You don't have access to that brain.")
             |> redirect(to: ~p"/workspace")}

          true ->
            brain = Brains.with_runtime(brain)

            {:ok,
             socket
             |> assign(:page_title, "#{brain.name} — Skills")
             |> assign(:user, user)
             |> assign(:brain, brain)
             |> assign(:status, machine_status(brain))
             |> load_skills()}
        end
    end
  end

  @impl true
  def handle_event("refresh", _params, socket) do
    {:noreply, load_skills(socket)}
  end

  defp load_skills(socket) do
    case Brains.list_skills(socket.assigns.brain) do
      {:ok, %{"skills" => skills}} when is_list(skills) ->
        # Brains run in a Linux container (Docker in dev, microVM in
        # prod). The openclaw skill catalog includes a lot of
        # workstation-flavored skills (1Password CLI, Apple Notes,
        # Bear, brew-installed tools…) that can't run there. Hide
        # them: the page is "what THIS brain can do," not the catalog.
        # Anything `eligible: false` means a required binary isn't on
        # the brain's PATH — by definition not actually usable.
        {usable, hidden} = Enum.split_with(skills, & &1["eligible"])

        socket
        |> assign(:skills, usable)
        |> assign(:hidden_count, length(hidden))
        |> assign(:load_error, nil)

      {:ok, _other} ->
        socket
        |> assign(:skills, [])
        |> assign(:hidden_count, 0)
        |> assign(:load_error, nil)

      {:error, reason} ->
        socket
        |> assign(:skills, [])
        |> assign(:hidden_count, 0)
        |> assign(:load_error, reason)
    end
  end

  defp machine_status(%Brain{machine: nil}), do: :no_machine
  defp machine_status(%Brain{machine: m}), do: m.status

  # ── Render ──────────────────────────────────────────────────────

  @impl true
  def render(assigns) do
    ~H"""
    <div class="h-dvh flex bg-base-100 text-base-content">
      <.sidebar user={@user} brain={@brain} status={@status} section={:skills} />

      <main class="flex-1 min-w-0 overflow-y-auto">
        <div class="max-w-3xl mx-auto px-8 py-10">
          <div class="flex items-baseline justify-between mb-6">
            <div>
              <h1 class="display text-3xl tracking-tight">Skills</h1>
              <p class="text-sm opacity-60 mt-1">
                What this brain can do right now.
                <%= if @skills != [] do %>
                  <span class="opacity-50">·</span> {length(@skills)} active
                <% end %>
              </p>
            </div>
            <button
              phx-click="refresh"
              class="text-xs opacity-60 hover:opacity-100 transition-opacity"
            >
              Refresh
            </button>
          </div>

          <%= cond do %>
            <% @load_error -> %>
              <.error_panel reason={@load_error} status={@status} />
            <% @skills == [] -> %>
              <p class="opacity-60 text-sm">No skills are active on this brain yet.</p>
            <% true -> %>
              <ul class="flex flex-col gap-3">
                <%= for skill <- @skills do %>
                  <.skill_row skill={skill} />
                <% end %>
              </ul>
          <% end %>

          <%= if @hidden_count > 0 do %>
            <p class="mt-8 text-xs opacity-40">
              {@hidden_count} workstation-only skills hidden — they need tools that aren't in the brain runtime.
            </p>
          <% end %>
        </div>
      </main>
    </div>
    """
  end

  attr :skill, :map, required: true

  defp skill_row(assigns) do
    ~H"""
    <li class="flex gap-3 p-4 rounded-lg border border-base-content/10 bg-base-200/30">
      <div class="text-2xl leading-none w-8 shrink-0 pt-0.5">
        {@skill["emoji"] || "·"}
      </div>
      <div class="min-w-0 flex-1">
        <div class="flex items-baseline gap-2 flex-wrap">
          <span class="font-medium">{@skill["name"]}</span>
          <span class="text-xs opacity-50">{@skill["skillKey"]}</span>
          <%= for badge <- skill_badges(@skill) do %>
            <span class={"text-[10px] px-1.5 py-0.5 rounded " <> badge.class}>
              {badge.label}
            </span>
          <% end %>
        </div>
        <p class="text-sm opacity-70 mt-1">{@skill["description"]}</p>
      </div>
    </li>
    """
  end

  attr :reason, :any, required: true
  attr :status, :atom, required: true

  defp error_panel(assigns) do
    ~H"""
    <div class="p-4 rounded-lg border border-warning/30 bg-warning/5 text-sm">
      <p class="font-medium">Couldn't load skills.</p>
      <p class="opacity-70 mt-1">{error_message(@reason, @status)}</p>
    </div>
    """
  end

  # Visible badges, in order. The skill list is already pre-filtered
  # to eligible skills, so "missing requirements" can't fire here —
  # only state-flavored signals (always-on, disabled, allowlist).
  defp skill_badges(skill) do
    []
    |> badge_if(skill["always"], "Always on", "bg-primary/15 text-primary")
    |> badge_if(skill["disabled"], "Disabled", "bg-base-content/10 text-base-content/60")
    |> badge_if(skill["blockedByAllowlist"], "Blocked", "bg-error/15 text-error")
  end

  defp badge_if(badges, false, _label, _class), do: badges
  defp badge_if(badges, nil, _label, _class), do: badges

  defp badge_if(badges, true, label, class),
    do: badges ++ [%{label: label, class: class}]

  defp error_message(:no_machine, _),
    do: "This brain hasn't been provisioned yet."

  defp error_message(:no_endpoint_url, :running),
    do:
      "Brain is running but has no recorded endpoint. Try reprovisioning so the address gets stored."

  defp error_message(:no_endpoint_url, _),
    do: "Brain isn't reachable yet — wait for provisioning to finish, then refresh."

  defp error_message(:no_credentials, _),
    do: "Brain has no auth credentials yet. Reprovision the brain to mint them."

  defp error_message({:rpc_error, %{"message" => msg}}, _) when is_binary(msg),
    do: "Gateway returned an error: #{msg}"

  defp error_message(reason, _), do: "Couldn't reach the brain: #{inspect(reason)}"
end
