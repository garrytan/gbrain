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

  alias GBrain.Brains
  alias GBrainWeb.Workspace.BrainAccess
  import GBrainWeb.Workspace.BrainSidebar.Components

  @impl true
  def mount(%{"brain_id" => brain_id}, _session, socket) do
    user = socket.assigns[:current_user]

    case BrainAccess.authorize(user, brain_id) do
      {:redirect, path, msg} ->
        {:ok, socket |> put_flash(:error, msg) |> redirect(to: path)}

      {:ok, brain, org} ->
        brain = Brains.with_runtime(brain)

        {:ok,
         socket
         |> assign(:page_title, "#{brain.name} — Skills")
         |> assign(:user, user)
         |> assign(:brain, brain)
         |> assign(:org, org)
         |> assign(:status, Brains.derive_status(brain))
         |> load_skills()}
    end
  end

  @impl true
  def handle_event("refresh", _params, socket) do
    {:noreply, load_skills(socket)}
  end

  defp load_skills(socket) do
    case Brains.list_skills(socket.assigns.brain) do
      {:ok, %{"skills" => skills}} when is_list(skills) ->
        socket
        |> assign(:skills, skills)
        |> assign(:load_error, nil)

      {:ok, _other} ->
        socket
        |> assign(:skills, [])
        |> assign(:load_error, nil)

      {:error, reason} ->
        socket
        |> assign(:skills, [])
        |> assign(:load_error, reason)
    end
  end

  # ── Render ──────────────────────────────────────────────────────

  @impl true
  def render(assigns) do
    ~H"""
    <div class="h-dvh flex bg-base-100 text-base-content">
      <.sidebar user={@user} brain={@brain} org={@org} status={@status} section={:skills} />

      <main class="flex-1 min-w-0 overflow-y-auto">
        <.mobile_brain_topbar
          user={@user}
          brain={@brain}
          org={@org}
          status={@status}
          section={:skills}
        />
        <div class="max-w-3xl mx-auto px-6 sm:px-8 py-10">
          <div class="flex items-baseline justify-between mb-6">
            <div>
              <h1 class="display text-3xl tracking-tight">Skills</h1>
              <p class="text-sm opacity-60 mt-1">
                What this brain knows how to do.
                <%= if @skills != [] do %>
                  <span class="opacity-50">·</span> {length(@skills)} total · {Enum.count(
                    @skills,
                    & &1["eligible"]
                  )} ready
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
              <p class="opacity-60 text-sm">No skills found.</p>
            <% true -> %>
              <ul class="flex flex-col gap-3">
                <%= for skill <- @skills do %>
                  <.skill_row skill={skill} />
                <% end %>
              </ul>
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

  # Visible badges, in order. Only show ones that mean something — a
  # skill that's eligible + enabled + not bundled doesn't need a row of
  # green pills, it just shows up as the description.
  defp skill_badges(skill) do
    []
    |> badge_if(skill["always"], "Always on", "bg-primary/15 text-primary")
    |> badge_if(skill["disabled"], "Disabled", "bg-base-content/10 text-base-content/60")
    |> badge_if(
      skill["blockedByAllowlist"],
      "Blocked",
      "bg-error/15 text-error"
    )
    |> badge_if(
      skill["eligible"] == false and not skill["disabled"],
      "Missing requirements",
      "bg-warning/15 text-warning"
    )
  end

  defp badge_if(badges, false, _label, _class), do: badges
  defp badge_if(badges, nil, _label, _class), do: badges

  defp badge_if(badges, true, label, class),
    do: badges ++ [%{label: label, class: class}]

  defp error_message(:no_machine, _),
    do: "This brain hasn't been set up yet."

  defp error_message(:no_endpoint_url, :running),
    do: "This brain is running but isn't reachable. Try reprovisioning to repair it."

  defp error_message(:no_endpoint_url, _),
    do: "This brain isn't reachable yet — wait for setup to finish, then refresh."

  defp error_message(:no_credentials, _),
    do: "This brain hasn't been paired yet. Reprovision to fix it."

  defp error_message(:gateway_readiness_timeout, _),
    do: "This brain didn't answer in time. It may still be starting up — try again in a moment."

  defp error_message(:pairing_timeout, _),
    do: "This brain hasn't finished pairing yet. Wait another minute, then refresh."

  defp error_message({:rpc_error, %{"message" => "pairing required"}}, _),
    do: "This brain hasn't finished pairing yet. Wait a moment, then refresh."

  defp error_message({:rpc_error, %{"message" => msg}}, _) when is_binary(msg),
    do: msg

  defp error_message({:rpc_error, _}, _),
    do: "Couldn't reach this brain right now. Try again in a moment."

  defp error_message(reason, _) do
    require Logger

    Logger.warning(
      "[brain_skills] unmapped skills error reaching the UI: #{inspect(reason)} — add an error_message/2 clause"
    )

    "Couldn't load skills right now. Try again in a moment."
  end
end
