defmodule GBrainWeb.Ministry.SystemLive do
  @moduledoc """
  Operator's view of the runtime the mothership itself is running on.

  Three sections, in the order an operator cares about when something
  is misbehaving:

    * **Oban** — queue depth per configured queue + a deep link into
      the full Oban dashboard for retries / kills / inspection.
    * **Node** — BEAM stats (uptime, memory by class, process count,
      scheduler queue, Elixir + OTP versions).
    * **Database** — repo pool stats.

  Snapshot on mount + manual refresh, same pattern as the rest of
  `/ministry/*`. The data is cheap to gather — `:erlang.memory/0`,
  a `count(*)` per Oban state, `Ecto.Adapters.SQL.query!/3` —
  but we'd rather pin the picture during a triage session than
  watch numbers jitter.
  """

  use GBrainWeb, :live_view

  alias GBrain.Repo
  import Ecto.Query
  import GBrainWeb.MinistryChrome, only: [chrome: 1]
  import GBrainWeb.MinistryComponents

  @impl true
  def mount(_params, _session, socket) do
    {:ok, assign_snapshot(socket)}
  end

  @impl true
  def handle_event("refresh", _params, socket) do
    {:noreply, assign_snapshot(socket)}
  end

  defp assign_snapshot(socket) do
    socket
    |> assign(:page_title, "ministry · system")
    |> assign(:node_stats, node_stats())
    |> assign(:oban_stats, oban_stats())
    |> assign(:oban_states, oban_states())
    |> assign(:db_stats, db_stats())
    |> assign(:refreshed_at, DateTime.utc_now())
  end

  # ── Data ────────────────────────────────────────────────────────

  defp node_stats do
    memory = :erlang.memory()
    {uptime_ms, _} = :erlang.statistics(:wall_clock)

    %{
      node: Node.self() |> Atom.to_string(),
      uptime_ms: uptime_ms,
      elixir_version: System.version(),
      otp_release: List.to_string(:erlang.system_info(:otp_release)),
      process_count: :erlang.system_info(:process_count),
      process_limit: :erlang.system_info(:process_limit),
      port_count: :erlang.system_info(:port_count),
      schedulers_online: :erlang.system_info(:schedulers_online),
      run_queue: :erlang.statistics(:run_queue),
      memory_total: memory[:total],
      memory_processes: memory[:processes],
      memory_atom: memory[:atom],
      memory_binary: memory[:binary],
      memory_code: memory[:code],
      memory_ets: memory[:ets]
    }
  end

  # Group Oban.Job rows by queue + state so the operator can see
  # exactly where work is piling up. `available` + `executing` are
  # the two "right now" numbers; `scheduled` + `retryable` are the
  # backlog and the recovery queue.
  defp oban_states,
    do: ~w(available executing scheduled retryable completed discarded cancelled)

  defp oban_stats do
    rows =
      from(j in Oban.Job,
        group_by: [j.queue, j.state],
        select: {j.queue, j.state, count(j.id)}
      )
      |> Repo.all()

    queues =
      rows
      |> Enum.group_by(fn {queue, _, _} -> queue end, fn {_, state, n} -> {state, n} end)
      |> Enum.map(fn {queue, pairs} -> {queue, Map.new(pairs)} end)
      |> Enum.sort_by(fn {queue, _} -> queue end)

    totals =
      Enum.reduce(oban_states(), %{}, fn state, acc ->
        sum =
          rows
          |> Enum.filter(fn {_, s, _} -> s == state end)
          |> Enum.reduce(0, fn {_, _, n}, sum -> sum + n end)

        Map.put(acc, state, sum)
      end)

    %{queues: queues, totals: totals}
  end

  defp db_stats do
    cfg = Repo.config()

    %{
      pool_size: Keyword.get(cfg, :pool_size, 10),
      database: Keyword.get(cfg, :database, "—"),
      hostname: Keyword.get(cfg, :hostname, "—")
    }
  end

  # ── Render ──────────────────────────────────────────────────────

  @impl true
  def render(assigns) do
    ~H"""
    <.chrome
      section={:system}
      page_title="system"
      page_subtitle={"snapshot at " <> Calendar.strftime(@refreshed_at, "%Y-%m-%d %H:%M:%S UTC")}
    >
      <:actions>
        <button
          phx-click="refresh"
          class="text-sm uppercase tracking-[0.18em] text-base-content/65 hover:text-base-content underline underline-offset-4 decoration-base-content/25 hover:decoration-base-content/60 transition-colors min-h-[44px] px-2"
        >
          refresh
        </button>
      </:actions>

      <.page_body>
        <section aria-labelledby="oban-heading">
          <div class="flex items-baseline justify-between gap-3 mb-4 flex-wrap">
            <.section_header
              id="oban-heading"
              title="background jobs"
              hint="every worker the mothership runs through Oban"
            />
            <.link
              navigate={~p"/ministry/oban"}
              class="text-sm uppercase tracking-[0.18em] text-base-content/65 hover:text-base-content underline underline-offset-4 decoration-base-content/25 hover:decoration-base-content/60 transition-colors"
            >
              open oban dashboard →
            </.link>
          </div>

          <.data_table>
            <:head>
              <th class="text-left font-normal py-2">queue</th>
              <th
                :for={state <- @oban_states}
                class="text-right font-normal py-2 px-3"
              >
                {state}
              </th>
            </:head>
            <:body>
              <tr :for={{queue, by_state} <- @oban_stats.queues} class="hover:bg-base-content/5">
                <td class="py-2 text-base-content/80">{queue}</td>
                <td
                  :for={state <- @oban_states}
                  class={[
                    "py-2 px-3 text-right tabular-nums",
                    state_count_color(state, Map.get(by_state, state, 0))
                  ]}
                >
                  {Map.get(by_state, state, 0)}
                </td>
              </tr>
              <tr class="border-t border-base-content/15">
                <td class="py-2 uppercase tracking-[0.18em] text-base-content/55">total</td>
                <td
                  :for={state <- @oban_states}
                  class={[
                    "py-2 px-3 text-right tabular-nums",
                    state_count_color(state, Map.get(@oban_stats.totals, state, 0))
                  ]}
                >
                  {Map.get(@oban_stats.totals, state, 0)}
                </td>
              </tr>
            </:body>
          </.data_table>
        </section>

        <section aria-labelledby="node-heading">
          <.section_header id="node-heading" title="node" />

          <dl class="grid grid-cols-1 sm:grid-cols-2 gap-x-10 gap-y-2 text-sm">
            <.kv label="node" value={@node_stats.node} />
            <.kv label="uptime" value={format_uptime(@node_stats.uptime_ms)} />
            <.kv label="elixir" value={"v" <> @node_stats.elixir_version} />
            <.kv label="otp" value={@node_stats.otp_release} />
            <.kv label="schedulers" value={Integer.to_string(@node_stats.schedulers_online)} />
            <.kv label="run queue" value={Integer.to_string(@node_stats.run_queue)} />
            <.kv
              label="processes"
              value={"#{@node_stats.process_count} / #{@node_stats.process_limit}"}
            />
            <.kv label="ports" value={Integer.to_string(@node_stats.port_count)} />
          </dl>

          <div class="mt-6">
            <h3 class="text-sm uppercase tracking-[0.18em] text-base-content/55 mb-3">memory</h3>
            <.data_table>
              <:head>
                <th class="text-left font-normal py-2">class</th>
                <th class="text-right font-normal py-2 px-3">bytes</th>
                <th class="text-right font-normal py-2 px-3">human</th>
                <th class="text-right font-normal py-2 px-3">% of total</th>
              </:head>
              <:body>
                <.mem_row
                  label="total"
                  value={@node_stats.memory_total}
                  total={@node_stats.memory_total}
                />
                <.mem_row
                  label="processes"
                  value={@node_stats.memory_processes}
                  total={@node_stats.memory_total}
                />
                <.mem_row
                  label="binary"
                  value={@node_stats.memory_binary}
                  total={@node_stats.memory_total}
                />
                <.mem_row label="ets" value={@node_stats.memory_ets} total={@node_stats.memory_total} />
                <.mem_row
                  label="code"
                  value={@node_stats.memory_code}
                  total={@node_stats.memory_total}
                />
                <.mem_row
                  label="atom"
                  value={@node_stats.memory_atom}
                  total={@node_stats.memory_total}
                />
              </:body>
            </.data_table>
          </div>
        </section>

        <section aria-labelledby="db-heading">
          <.section_header id="db-heading" title="database" />

          <dl class="grid grid-cols-1 sm:grid-cols-2 gap-x-10 gap-y-2 text-sm">
            <.kv label="database" value={to_string(@db_stats.database)} />
            <.kv label="host" value={to_string(@db_stats.hostname)} />
            <.kv label="pool size" value={Integer.to_string(@db_stats.pool_size)} />
          </dl>
        </section>
      </.page_body>
    </.chrome>
    """
  end

  # ── Internal components ─────────────────────────────────────────

  attr :label, :string, required: true
  attr :value, :string, required: true

  defp kv(assigns) do
    ~H"""
    <div class="contents">
      <dt class="text-base-content/55 uppercase tracking-[0.18em] text-xs sm:text-sm">{@label}</dt>
      <dd class="text-base-content/85 tabular-nums">{@value}</dd>
    </div>
    """
  end

  attr :label, :string, required: true
  attr :value, :integer, required: true
  attr :total, :integer, required: true

  defp mem_row(assigns) do
    ~H"""
    <tr class="hover:bg-base-content/5">
      <td class="py-2 text-base-content/80">{@label}</td>
      <td class="py-2 px-3 text-right tabular-nums text-base-content/55">{@value}</td>
      <td class="py-2 px-3 text-right tabular-nums">{format_bytes(@value)}</td>
      <td class="py-2 px-3 text-right tabular-nums text-base-content/55">
        {format_pct(@value, @total)}
      </td>
    </tr>
    """
  end

  # ── Formatters ──────────────────────────────────────────────────

  defp format_uptime(ms) do
    s = div(ms, 1000)
    d = div(s, 86_400)
    h = div(rem(s, 86_400), 3600)
    m = div(rem(s, 3600), 60)

    cond do
      d > 0 -> "#{d}d #{h}h #{m}m"
      h > 0 -> "#{h}h #{m}m"
      true -> "#{m}m"
    end
  end

  @kib 1024
  @mib 1024 * @kib
  @gib 1024 * @mib

  defp format_bytes(b) when b >= @gib, do: "#{Float.round(b / @gib, 2)} GiB"
  defp format_bytes(b) when b >= @mib, do: "#{Float.round(b / @mib, 1)} MiB"
  defp format_bytes(b) when b >= @kib, do: "#{Float.round(b / @kib, 1)} KiB"
  defp format_bytes(b), do: "#{b} B"

  defp format_pct(_, 0), do: "—"
  defp format_pct(v, total), do: "#{Float.round(v / total * 100, 1)}%"

  # `executing` is the only count we positively want to see > 0 (work
  # is happening). `available` / `scheduled` are fine until they
  # spike; `retryable` is a "look at me" — every row is a worker that
  # failed and is waiting to try again.
  defp state_count_color("retryable", n) when n > 0, do: "text-warning"
  defp state_count_color("discarded", n) when n > 0, do: "text-error"
  defp state_count_color(_, 0), do: "text-base-content/30"
  defp state_count_color(_, _), do: "text-base-content/80"
end
