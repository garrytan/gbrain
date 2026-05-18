defmodule GBrainWeb.Workspace.HarnessSkillsLive do
  @moduledoc """
  Read-only view of the skills installed in a brain — what the agent
  knows how to do. Each row shows the skill's name, a one-line
  description, and any state flags (always-on, disabled, missing
  requirements).

  Data comes from `Harnesses.list_skills/1`, which speaks `skills.status`
  to the openclaw gateway. Read once at mount; the Refresh button
  re-queries.

  Operator-shaped version of the same data lives under /ministry
  (`GBrainWeb.Ministry.HarnessSkillsLive`) — same source, different
  audience.
  """

  use GBrainWeb, :live_view

  alias GBrain.Harnesses
  alias GBrainWeb.Workspace.{HarnessAccess, LoadError}
  import GBrainWeb.Workspace.HarnessSidebar.Components

  @impl true
  def mount(%{"harness_id" => harness_id}, _session, socket) do
    user = socket.assigns[:current_user]

    case HarnessAccess.authorize(user, harness_id) do
      {:redirect, path, msg} ->
        {:ok, socket |> put_flash(:error, msg) |> redirect(to: path)}

      {:ok, harness, org} ->
        harness = Harnesses.with_runtime(harness)

        {:ok,
         socket
         |> assign(:page_title, "#{harness.name} — Skills")
         |> assign(:user, user)
         |> assign(:harness, harness)
         |> assign(:org, org)
         |> assign(:status, Harnesses.derive_status(harness))
         |> load_skills()}
    end
  end

  @impl true
  def handle_event("refresh", _params, socket) do
    {:noreply, load_skills(socket)}
  end

  defp load_skills(socket) do
    case Harnesses.list_skills(socket.assigns.harness) do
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
      <.sidebar user={@user} harness={@harness} status={@status} section={:skills} />

      <main id="main-content" class="flex-1 min-w-0 overflow-y-auto">
        <.mobile_brain_topbar
          user={@user}
          harness={@harness}
          status={@status}
          section={:skills}
        />
        <div class="max-w-4xl mx-auto px-6 sm:px-10 pt-12 pb-24">
          <div class="flex items-baseline justify-between mb-6">
            <div>
              <h1 class="display text-3xl tracking-tight">Skills</h1>
              <p class="text-sm opacity-60 mt-1">
                What this brain knows how to do.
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
              <.error_panel reason={@load_error} status={@status} harness={@harness} />
            <% @skills == [] -> %>
              <.empty_state />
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
    <li class={"p-4 rounded-lg border border-base-content/10 bg-base-200/30 " <> if(disabled?(@skill), do: "opacity-60", else: "")}>
      <div class="flex items-baseline gap-2 flex-wrap">
        <span :if={@skill["emoji"]} class="text-base shrink-0">{@skill["emoji"]}</span>
        <p class="font-medium">{name_label(@skill)}</p>
        <span
          :for={badge <- skill_badges(@skill)}
          class={"text-[10px] px-1.5 py-0.5 rounded " <> badge.class}
        >
          {badge.label}
        </span>
      </div>
      <p :if={desc = description_label(@skill)} class="text-sm opacity-70 mt-1">
        {desc}
      </p>
    </li>
    """
  end

  defp empty_state(assigns) do
    ~H"""
    <div class="rounded-lg border border-base-content/10 bg-base-200/30 p-6">
      <p class="font-medium">No skills yet.</p>
      <p class="text-sm opacity-70 mt-2 leading-relaxed">
        Skills are how your brain learns to do new things — read email,
        watch a website, summarize a meeting. We'll show installed
        skills here as they're added.
      </p>
    </div>
    """
  end

  attr :reason, :any, required: true
  attr :status, :atom, required: true
  attr :harness, :map, required: true

  defp error_panel(assigns) do
    ~H"""
    <div class="p-4 rounded-lg border border-warning/30 bg-warning/5 text-sm">
      <p class="font-medium">Couldn't load skills.</p>
      <p class="opacity-70 mt-1">{error_message(@reason, @status, @harness)}</p>
    </div>
    """
  end

  # ── Display helpers ─────────────────────────────────────────────

  defp name_label(%{"name" => name}) when is_binary(name) and name != "", do: name
  defp name_label(%{"skillKey" => key}) when is_binary(key), do: key
  defp name_label(_), do: "(unnamed)"

  defp description_label(%{"description" => desc}) when is_binary(desc) and desc != "", do: desc
  defp description_label(_), do: nil

  defp disabled?(%{"disabled" => true}), do: true
  defp disabled?(_), do: false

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
      "Needs setup",
      "bg-warning/15 text-warning"
    )
  end

  defp badge_if(badges, false, _label, _class), do: badges
  defp badge_if(badges, nil, _label, _class), do: badges

  defp badge_if(badges, true, label, class),
    do: badges ++ [%{label: label, class: class}]

  # Same error-mapping pattern as HarnessScheduleLive — keep them parallel
  # so a future protocol change updates both at once.
  defp error_message(:no_machine, _, _),
    do: "This brain hasn't been set up yet."

  defp error_message(:no_endpoint_url, :running, _),
    do: "This brain is running but isn't reachable. Try reprovisioning to repair it."

  defp error_message(:no_endpoint_url, _, _),
    do: "This brain isn't reachable yet — wait for setup to finish, then refresh."

  defp error_message(:no_credentials, _, _),
    do: "This brain hasn't been paired yet. Reprovision to fix it."

  defp error_message(:gateway_readiness_timeout, _, _),
    do: "This brain didn't answer in time. It may still be starting up — try again in a moment."

  defp error_message(:pairing_timeout, _, _),
    do: "This brain hasn't finished pairing yet. Wait another minute, then refresh."

  defp error_message(:service_unavailable, _, _),
    do: "The brain is starting up. Try again in a moment."

  defp error_message({:rpc_error, %{"message" => "pairing required"}}, _, _),
    do: "This brain hasn't finished pairing yet. Wait a moment, then refresh."

  defp error_message({:rpc_error, %{"message" => msg}}, _, _) when is_binary(msg),
    do: msg

  defp error_message({:rpc_error, _}, _, harness) do
    if Harnesses.warming_up?(harness) do
      "This brain is still warming up. Give it another minute, then refresh."
    else
      "Couldn't reach this brain right now. Try again in a moment."
    end
  end

  defp error_message(reason, _, harness),
    do: LoadError.report(reason, harness, :skills)
end
