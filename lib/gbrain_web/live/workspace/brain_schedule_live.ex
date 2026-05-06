defmodule GBrainWeb.Workspace.BrainScheduleLive do
  @moduledoc """
  Read-only view of the cron triggers a brain has scheduled. Shows
  each trigger in plain English (via `GBrain.Cron.Humanize`), what
  runs when it fires, and the last/next firing timestamps.

  Data comes from `Brains.list_schedules/1`, which speaks to the
  brain's agent gateway. Read once at mount; the Refresh button
  re-queries.

  V1 is read-only — no add/remove/edit. The brain registers
  schedules itself (via skill triggers); a future surface for
  human-managed schedules is its own plan.
  """

  use GBrainWeb, :live_view

  alias GBrain.Brains
  alias GBrain.Cron.Humanize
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
         |> assign(:page_title, "#{brain.name} — Schedule")
         |> assign(:user, user)
         |> assign(:brain, brain)
         |> assign(:org, org)
         |> assign(:status, Brains.derive_status(brain))
         |> load_schedules()}
    end
  end

  @impl true
  def handle_event("refresh", _params, socket) do
    {:noreply, load_schedules(socket)}
  end

  defp load_schedules(socket) do
    case Brains.list_schedules(socket.assigns.brain) do
      {:ok, %{"schedules" => schedules}} when is_list(schedules) ->
        socket
        |> assign(:schedules, schedules)
        |> assign(:load_error, nil)

      {:ok, _other} ->
        socket
        |> assign(:schedules, [])
        |> assign(:load_error, nil)

      {:error, reason} ->
        socket
        |> assign(:schedules, [])
        |> assign(:load_error, reason)
    end
  end

  # ── Render ──────────────────────────────────────────────────────

  @impl true
  def render(assigns) do
    ~H"""
    <div class="h-dvh flex bg-base-100 text-base-content">
      <.sidebar user={@user} brain={@brain} status={@status} section={:schedule} />

      <main id="main-content" class="flex-1 min-w-0 overflow-y-auto">
        <.mobile_brain_topbar
          user={@user}
          brain={@brain}
          status={@status}
          section={:schedule}
        />
        <div class="max-w-3xl mx-auto px-6 sm:px-8 py-10">
          <div class="flex items-baseline justify-between mb-6">
            <div>
              <h1 class="display text-3xl tracking-tight">Schedule</h1>
              <p class="text-sm opacity-60 mt-1">
                When this brain runs on its own.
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
            <% @schedules == [] -> %>
              <.empty_state />
            <% true -> %>
              <ul class="flex flex-col gap-3">
                <%= for schedule <- @schedules do %>
                  <.schedule_row schedule={schedule} />
                <% end %>
              </ul>
          <% end %>
        </div>
      </main>
    </div>
    """
  end

  attr :schedule, :map, required: true

  defp schedule_row(assigns) do
    ~H"""
    <li class="p-4 rounded-lg border border-base-content/10 bg-base-200/30">
      <p class="font-medium">{trigger_label(@schedule)}</p>
      <p class="text-sm opacity-70 mt-1">
        Runs <span class="font-medium opacity-90">{target_label(@schedule)}</span>
        <%= if desc = @schedule["description"] do %>
          <span class="opacity-70"> —  {desc}</span>
        <% end %>
      </p>
      <dl class="grid grid-cols-2 gap-x-6 gap-y-1 text-xs mt-3 opacity-70">
        <dt>Last fired</dt>
        <dd>{format_at(@schedule["last_fired_at"], "Never")}</dd>
        <dt>Next</dt>
        <dd>{format_at(@schedule["next_fire_at"], "—")}</dd>
      </dl>
    </li>
    """
  end

  defp empty_state(assigns) do
    ~H"""
    <div class="rounded-lg border border-base-content/10 bg-base-200/30 p-6">
      <p class="font-medium">No schedule yet.</p>
      <p class="text-sm opacity-70 mt-2 leading-relaxed">
        Your brain runs only when you ask it to. As you turn on
        abilities, they'll add scheduled tasks here automatically.
      </p>
    </div>
    """
  end

  attr :reason, :any, required: true
  attr :status, :atom, required: true

  defp error_panel(assigns) do
    ~H"""
    <div class="p-4 rounded-lg border border-warning/30 bg-warning/5 text-sm">
      <p class="font-medium">Couldn't load the schedule.</p>
      <p class="opacity-70 mt-1">{error_message(@reason, @status)}</p>
    </div>
    """
  end

  # ── Display helpers ─────────────────────────────────────────────

  defp trigger_label(%{"cron" => cron}) when is_binary(cron) and cron != "" do
    case Humanize.describe(cron) do
      {:ok, human} -> human
      {:fallback, raw} -> raw
    end
  end

  defp trigger_label(_), do: "(unknown trigger)"

  defp target_label(%{"target" => target}) when is_binary(target) and target != "", do: target
  defp target_label(_), do: "(unknown)"

  defp format_at(nil, fallback), do: fallback
  defp format_at("", fallback), do: fallback

  defp format_at(iso, _fallback) when is_binary(iso) do
    case DateTime.from_iso8601(iso) do
      {:ok, dt, _offset} -> Calendar.strftime(dt, "%b %-d, %Y at %-I:%M %p UTC")
      _ -> iso
    end
  end

  defp format_at(_, fallback), do: fallback

  # Same error-mapping pattern as BrainSkillsLive — keep them parallel
  # so a future protocol change updates both at once.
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
      "[brain_schedule] unmapped schedule error reaching the UI: #{inspect(reason)} — add an error_message/2 clause"
    )

    "Couldn't load the schedule right now. Try again in a moment."
  end
end
