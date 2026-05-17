defmodule GBrainWeb.Workspace.HarnessScheduleLive do
  @moduledoc """
  Read-only view of the cron triggers a brain has scheduled. Shows
  each trigger in plain English (via `GBrain.Cron.Humanize`), what
  runs when it fires, and the last/next firing timestamps.

  Data comes from `Harnesses.list_schedules/1`, which speaks to the
  brain's agent gateway. Read once at mount; the Refresh button
  re-queries.

  V1 is read-only — no add/remove/edit. The brain registers
  schedules itself (via skill triggers); a future surface for
  human-managed schedules is its own plan.
  """

  use GBrainWeb, :live_view

  alias GBrain.Harnesses
  alias GBrain.Cron.Humanize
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
         |> assign(:page_title, "#{harness.name} — Schedule")
         |> assign(:user, user)
         |> assign(:harness, harness)
         |> assign(:org, org)
         |> assign(:status, Harnesses.derive_status(harness))
         |> load_schedules()}
    end
  end

  @impl true
  def handle_event("refresh", _params, socket) do
    {:noreply, load_schedules(socket)}
  end

  defp load_schedules(socket) do
    case Harnesses.list_schedules(socket.assigns.harness) do
      {:ok, %{"jobs" => jobs}} when is_list(jobs) ->
        socket
        |> assign(:schedules, jobs)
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
      <.sidebar user={@user} harness={@harness} status={@status} section={:schedule} />

      <main id="main-content" class="flex-1 min-w-0 overflow-y-auto">
        <.mobile_brain_topbar
          user={@user}
          harness={@harness}
          status={@status}
          section={:schedule}
        />
        <div class="max-w-4xl mx-auto px-6 sm:px-10 pt-12 pb-24">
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
              <.error_panel reason={@load_error} status={@status} harness={@harness} />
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
    <li class={"p-4 rounded-lg border border-base-content/10 bg-base-200/30 " <> if(disabled?(@schedule), do: "opacity-60", else: "")}>
      <div class="flex items-baseline gap-2 flex-wrap">
        <p class="font-medium">{name_label(@schedule)}</p>
        <p :if={trigger_label(@schedule) != name_label(@schedule)} class="text-sm opacity-70">
          — {trigger_label(@schedule)}
        </p>
        <span
          :if={disabled?(@schedule)}
          class="text-[10px] px-1.5 py-0.5 rounded bg-base-content/10 text-base-content/60"
        >
          Disabled
        </span>
      </div>
      <p :if={message = message_label(@schedule)} class="text-sm opacity-70 mt-1">
        Runs: <span class="opacity-90">{message}</span>
      </p>
      <p :if={desc = description_label(@schedule)} class="text-xs opacity-60 mt-1 italic">
        {desc}
      </p>
      <dl class="grid grid-cols-2 gap-x-6 gap-y-1 text-xs mt-3 opacity-70">
        <dt>Next</dt>
        <dd>{next_run_label(@schedule)}</dd>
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
  attr :harness, :map, required: true

  defp error_panel(assigns) do
    ~H"""
    <div class="p-4 rounded-lg border border-warning/30 bg-warning/5 text-sm">
      <p class="font-medium">Couldn't load the schedule.</p>
      <p class="opacity-70 mt-1">{error_message(@reason, @status, @harness)}</p>
    </div>
    """
  end

  # ── Display helpers ─────────────────────────────────────────────
  # Pulls fields out of openclaw's `cron.list` job shape:
  #   {"id", "name", "description", "enabled",
  #    "schedule" => {"kind" => "cron", "expr" => "..."},
  #    "payload" => {"kind" => "agentTurn", "message" => "..."},
  #    "state" => {"nextRunAtMs" => epoch_ms}}

  defp name_label(%{"name" => name}) when is_binary(name) and name != "", do: name
  defp name_label(%{"id" => id}) when is_binary(id), do: id
  defp name_label(_), do: "(unnamed)"

  defp trigger_label(%{"schedule" => %{"expr" => expr}}) when is_binary(expr) and expr != "" do
    Humanize.to_english(expr)
  end

  defp trigger_label(%{"schedule" => %{"kind" => kind}}), do: kind
  defp trigger_label(_), do: "(unknown trigger)"

  defp message_label(%{"payload" => %{"message" => msg}}) when is_binary(msg) and msg != "",
    do: msg

  defp message_label(_), do: nil

  defp description_label(%{"description" => desc}) when is_binary(desc) and desc != "", do: desc
  defp description_label(_), do: nil

  defp disabled?(%{"enabled" => false}), do: true
  defp disabled?(_), do: false

  defp next_run_label(%{"state" => %{"nextRunAtMs" => ms}}) when is_integer(ms) and ms > 0 do
    case DateTime.from_unix(ms, :millisecond) do
      {:ok, dt} -> Calendar.strftime(dt, "%b %-d, %Y at %-I:%M %p UTC")
      _ -> "—"
    end
  end

  defp next_run_label(_), do: "—"

  # Same error-mapping pattern as HarnessSkillsLive — keep them parallel
  # so a future protocol change updates both at once.
  #
  # 3-arity (reason, status, harness): the harness is only consulted
  # for the generic `{:rpc_error, _}` fallback so we can surface
  # "still warming up" copy during the cold-boot window. Every other
  # clause ignores it.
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
    do: LoadError.report(reason, harness, :schedule)
end
