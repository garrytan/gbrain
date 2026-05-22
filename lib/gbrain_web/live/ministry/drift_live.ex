defmodule GBrainWeb.Ministry.DriftLive do
  @moduledoc """
  Operator surface for entitlement-vs-machine runtime drift.

  Each row is a brain whose machine row diverges from its entitlement
  on at least one runtime field (docker_image, fly_size, memory_mb,
  volume_gb). Aligned brains and brains with one-sided nil
  (entitlement or machine not yet stamped) are filtered out — this
  page is signal-only.

  Read-only — no actions here. Acting on drift goes through the
  existing recreate/upgrade tooling. The data backs
  `GBrain.Fleet.Drift.scan_runtime_config/0`; same source as the
  `mix gbrain.fleet.drift` task.

  Snapshot on mount; explicit refresh button. See the
  fleet_live pattern for why we don't auto-refresh — operator
  dashboards benefit from a still picture.
  """

  use GBrainWeb, :live_view

  alias GBrain.Fleet.Drift

  import GBrainWeb.MinistryChrome, only: [chrome: 1, machines_subnav: 1]

  @impl true
  def mount(_params, _session, socket) do
    {:ok, assign_snapshot(socket)}
  end

  @impl true
  def handle_event("refresh", _params, socket) do
    {:noreply, assign_snapshot(socket)}
  end

  defp assign_snapshot(socket) do
    reports = Drift.scan_runtime_config()

    socket
    |> assign(:page_title, "admin · drift")
    |> assign(:reports, reports)
    |> assign(:refreshed_at, DateTime.utc_now())
  end

  @impl true
  def render(assigns) do
    ~H"""
    <.chrome
      section={:machines}
      page_title="machines · drift"
      page_subtitle="entitlement vs machine runtime config"
    >
      <:actions>
        <button
          type="button"
          phx-click="refresh"
          class="text-sm uppercase tracking-[0.18em] opacity-60 hover:opacity-100"
        >
          refresh
        </button>
      </:actions>

      <.machines_subnav active={:drift} />

      <section class="px-4 sm:px-8 pt-6 sm:pt-8 pb-12">
        <p class="text-sm text-base-content/55 mb-6">
          snapshotted {Calendar.strftime(@refreshed_at, "%Y-%m-%d %H:%M:%S UTC")}
        </p>

        <%= if @reports == [] do %>
          <p class="text-sm text-base-content/65">
            No drift detected. Every brain's machine matches its entitlement.
          </p>
        <% else %>
          <p class="text-sm text-base-content/65 mb-6">
            {length(@reports)} brain(s) with at least one field drifted.
          </p>

          <ul class="divide-y divide-base-content/15 border-y border-base-content/15">
            <li :for={r <- @reports} class="py-4">
              <div class="flex items-baseline justify-between gap-4">
                <div>
                  <.link
                    navigate={~p"/ministry/harnesses/#{r.harness.id}/activity"}
                    class="display text-lg hover:text-primary transition-colors"
                  >
                    {r.harness.name || "harness ##{r.harness.id}"}
                  </.link>
                  <span :if={r.org} class="text-sm text-base-content/55 ml-2">
                    {r.org.name}
                  </span>
                </div>
                <span class="text-sm text-base-content/45 tabular-nums">
                  harness {r.harness.id}
                </span>
              </div>

              <dl class="mt-3 grid grid-cols-1 sm:grid-cols-[10rem_1fr] gap-y-1.5 text-sm">
                <%= for d <- r.drifts do %>
                  <dt class="font-mono text-base-content/55 tabular-nums">
                    {d.field}
                  </dt>
                  <dd class="font-mono">
                    <span class="text-base-content/55">entitled</span>
                    <span class="ml-1">{inspect(d.expected)}</span>
                    <span class="mx-2 text-base-content/35">·</span>
                    <span class="text-base-content/55">running</span>
                    <span class="ml-1">{inspect(d.actual)}</span>
                  </dd>
                <% end %>
              </dl>
            </li>
          </ul>
        <% end %>
      </section>
    </.chrome>
    """
  end
end
