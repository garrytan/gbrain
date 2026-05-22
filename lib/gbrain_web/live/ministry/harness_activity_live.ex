defmodule GBrainWeb.Ministry.HarnessActivityLive do
  @moduledoc """
  Live tail of all brain↔mothership activity for an admin.

  Subscribes to `GBrain.Harnesses.AdminBus` for the brain at mount and
  appends every event to an in-memory buffer (capped — operators
  don't need a permanent log, they need to see what's happening
  *now*). When the buffer fills, the oldest events fall off.

  No persistence: if the LiveView dies and a new one mounts, the
  buffer starts empty. That's a deliberate choice — V1 trades
  history for simplicity. If a permanent log becomes useful later,
  the bus is the natural insertion point for a writer.
  """

  use GBrainWeb, :live_view

  alias GBrain.{Harnesses, Orgs}
  alias GBrain.Harnesses.AdminBus
  alias GBrain.Harnesses.Lifecycle
  alias GBrain.Inference.Reports

  @buffer_cap 500

  @impl true
  def mount(%{"harness_id" => harness_id}, _session, socket) do
    case parse_id(harness_id) do
      {:ok, id} ->
        case Harnesses.get(id) do
          nil ->
            {:ok,
             socket
             |> put_flash(:error, "Brain not found.")
             |> redirect(to: ~p"/ministry/harnesses")}

          harness ->
            harness = Harnesses.with_runtime(harness)
            if connected?(socket), do: AdminBus.subscribe(harness.id)

            {:ok,
             socket
             |> assign(:page_title, "admin · #{harness.name}")
             |> assign(:harness, harness)
             |> assign_diagnostics(harness)
             |> assign(:events, [])}
        end

      :error ->
        {:ok,
         socket
         |> put_flash(:error, "Brain not found.")
         |> redirect(to: ~p"/ministry/harnesses")}
    end
  end

  # Pulls together the static diagnostics fields the same way
  # `mix gbrain.harness.info` does — derived status, compute health,
  # last few lifecycle transitions, owning org. Cheap to recompute,
  # so we re-run it on each render rather than caching across events.
  defp assign_diagnostics(socket, harness) do
    org = harness.org_id && Orgs.get(harness.org_id)
    {tag, details} = Harnesses.compute_health(harness)
    harness_health = harness.machine && Harnesses.get_health(harness.machine)

    now = DateTime.utc_now()

    socket
    |> assign(:org, org)
    |> assign(:derived_status, Harnesses.derive_status(harness))
    |> assign(:compute_tag, tag)
    |> assign(:compute_details, details)
    |> assign(:compute_diagnosis, Harnesses.diagnose_compute_health({tag, details}))
    |> assign(:harness_health, harness_health)
    |> assign(:timeline, Lifecycle.timeline(harness, limit: 6))
    |> assign(:inference_24h, Reports.summary(harness.id, DateTime.add(now, -86_400, :second)))
    |> assign(:inference_7d, Reports.summary(harness.id, DateTime.add(now, -7 * 86_400, :second)))
    |> assign(
      :inference_30d,
      Reports.summary(harness.id, DateTime.add(now, -30 * 86_400, :second))
    )
  end

  @impl true
  def handle_info({:admin_event, event}, socket) do
    {:noreply, update(socket, :events, &prepend_capped(&1, event))}
  end

  defp prepend_capped(events, new_event) do
    [new_event | events] |> Enum.take(@buffer_cap)
  end

  defp buffer_cap, do: @buffer_cap

  defp parse_id(str) do
    case Integer.parse(str) do
      {n, ""} when n > 0 -> {:ok, n}
      _ -> :error
    end
  end

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh flex flex-col bg-base-100 text-base-content font-mono">
      <header class="border-b border-base-content/15 px-4 sm:px-6 py-4 flex items-baseline justify-between">
        <div>
          <h1 class="text-lg">
            <.link navigate={~p"/ministry/harnesses"} class="opacity-60 hover:opacity-100">
              admin
            </.link>
            <span class="opacity-30">/</span>
            brain #{@harness.id}
            <span class="opacity-50">— {@harness.name}</span>
          </h1>
          <p class="text-xs opacity-55 mt-1">
            org_id={@harness.org_id} · activity is live (not persisted)
          </p>
        </div>
        <p class="text-xs opacity-55">
          {length(@events)} / {buffer_cap()} events buffered
        </p>
      </header>

      <main id="main-content" class="flex-1 overflow-y-auto px-4 sm:px-6 py-4 space-y-6">
        <%!-- Diagnostics — the static "what is this thing" facts an
              operator wants when a user reports a problem. Mirrors the
              sections `mix gbrain.harness.info` prints, plus the exact
              CLI commands to run for live introspection. --%>
        <details open class="border border-base-content/15 rounded">
          <summary class="cursor-pointer px-3 py-2 text-xs uppercase tracking-wider opacity-70 hover:opacity-100">
            Diagnostics
          </summary>

          <div class="grid md:grid-cols-2 gap-x-8 gap-y-6 px-4 py-4 text-xs">
            <section>
              <p class="uppercase tracking-wider opacity-55 mb-2">Brain</p>
              <.kv label="id" value={@harness.id} />
              <.kv label="name" value={@harness.name} />
              <.kv label="agent" value={@harness.agent} />
              <.kv
                label="org"
                value={if @org, do: "#{@org.name} (##{@org.id})", else: "#{@harness.org_id}"}
              />
              <.kv label="created" value={format_at_full(@harness.inserted_at)} />
            </section>

            <section>
              <p class="uppercase tracking-wider opacity-55 mb-2">Status</p>
              <.kv label="derived" value={@derived_status} />
              <.kv label="compute" value={@compute_tag} />
              <p class="mt-2 opacity-75 leading-relaxed">{@compute_diagnosis}</p>
            </section>

            <section>
              <p class="uppercase tracking-wider opacity-55 mb-2">Machine</p>
              <%= if @harness.machine do %>
                <.kv label="adapter" value={@harness.machine.adapter} />
                <.kv label="status" value={@harness.machine.status} />
                <.kv label="external_id" value={@harness.machine.external_id || "(unset)"} />
                <.kv label="endpoint" value={@harness.machine.endpoint_url || "(unset)"} />
                <%= if @harness_health do %>
                  <.kv label="health_status" value={@harness_health.status} />
                  <.kv
                    label="last_probed"
                    value={format_at_full(@harness_health.last_probed_at)}
                  />
                  <.kv
                    label="failures"
                    value={@harness_health.consecutive_failures}
                  />
                <% else %>
                  <.kv label="health" value="(no probe yet)" />
                <% end %>
              <% else %>
                <p class="opacity-55">No machine row — brain hasn't been provisioned.</p>
              <% end %>
            </section>

            <section>
              <p class="uppercase tracking-wider opacity-55 mb-2">Fly</p>
              <%= if @harness.machine && @harness.machine.fly_detail do %>
                <% fd = @harness.machine.fly_detail %>
                <.kv label="app" value={fd.app_name} />
                <.kv label="machine" value={fd.fly_machine_id || "(unset)"} />
                <.kv label="region" value={fd.fly_region || "(unset)"} />
                <.kv label="volume" value={fd.volume_id || "(unset)"} />
                <.kv label="private_host" value={fd.private_host || "(unset)"} />
                <p :if={fd.fly_machine_id} class="mt-2">
                  <a
                    href={"https://fly.io/apps/#{fd.app_name}/machines/#{fd.fly_machine_id}"}
                    target="_blank"
                    rel="noopener"
                    class="underline opacity-70 hover:opacity-100"
                  >
                    Open in Fly dashboard ↗
                  </a>
                </p>
              <% else %>
                <p class="opacity-55">No Fly detail row (Docker adapter or unprovisioned).</p>
              <% end %>
            </section>

            <section class="md:col-span-2">
              <p class="uppercase tracking-wider opacity-55 mb-2">Inference</p>
              <div class="grid grid-cols-3 gap-6">
                <.inference_window label="24h" summary={@inference_24h} />
                <.inference_window label="7d" summary={@inference_7d} />
                <.inference_window label="30d" summary={@inference_30d} />
              </div>
              <p
                :if={
                  @inference_24h.calls == 0 and @inference_7d.calls == 0 and @inference_30d.calls == 0
                }
                class="opacity-55 mt-2"
              >
                No inference calls in the last 30 days.
              </p>
              <p class="opacity-55 mt-3 text-[11px] leading-relaxed">
                Cost split is in
                <.link
                  navigate={~p"/ministry/inference"}
                  class="underline opacity-80 hover:opacity-100"
                >
                  /ministry/inference
                </.link>
                — platform = ours, customer = theirs.
              </p>
            </section>

            <section class="md:col-span-2">
              <p class="uppercase tracking-wider opacity-55 mb-2">Recent transitions</p>
              <ul :if={@timeline != []} class="space-y-0.5">
                <li :for={t <- @timeline} class="opacity-80">
                  <span class="opacity-55">{format_at_full(t.occurred_at)}</span>
                  <span class="ml-2">[{t.source}]</span>
                  <span class="ml-2">{t.from_status || "∅"} → {t.to_status}</span>
                  <span :if={t.reason} class="ml-2 opacity-65">— {t.reason}</span>
                </li>
              </ul>
              <p :if={@timeline == []} class="opacity-55">No transitions yet.</p>
            </section>

            <section class="md:col-span-2">
              <p class="uppercase tracking-wider opacity-55 mb-2">How to debug</p>
              <p class="opacity-65 mb-2 leading-relaxed">
                Live activity below; for richer one-shot introspection,
                run these locally against the same brain id:
              </p>
              <ul class="space-y-1">
                <.cmd command={"HARNESS=#{@harness.id} mix gbrain.harness.info"}>
                  Print host + gateway state, recent timeline, active sessions
                </.cmd>
                <.cmd command={"HARNESS=#{@harness.id} mix gbrain.harness.tail"}>
                  Stream this same activity bus to your terminal
                </.cmd>
                <.cmd command={"HARNESS=#{@harness.id} mix gbrain.harness.ssh"}>
                  Open a shell inside the runtime container
                </.cmd>
                <.cmd command={"HARNESS=#{@harness.id} mix gbrain.harness.exec -- openclaw gateway health"}>
                  Ask the gateway whether it's healthy
                </.cmd>
                <.cmd command={"HARNESS=#{@harness.id} mix gbrain.harness.netcheck"}>
                  Probe the network path to the gateway
                </.cmd>
              </ul>
            </section>
          </div>
        </details>

        <div>
          <p :if={@events == []} class="text-sm opacity-55">
            Waiting for events. Anything that happens to brain #{@harness.id} appears here in real time.
          </p>

          <ul class="text-xs leading-relaxed">
            <li
              :for={event <- @events}
              class={[
                "border-l-2 pl-3 py-1 mb-1 break-words",
                kind_border(event.kind)
              ]}
            >
              <span class="opacity-50">{format_at(event.at)}</span>
              <span class={["ml-2 uppercase tracking-wider text-[10px]", kind_text(event.kind)]}>
                {event.kind}
              </span>
              <span class="ml-2 opacity-65">[{event.source}]</span>
              <span class="ml-2">{event.summary}</span>

              <details :if={event.detail not in [nil, %{}]} class="mt-1 ml-1">
                <summary class="text-[10px] opacity-55 cursor-pointer">detail</summary>
                <pre class="mt-1 text-[11px] opacity-75 whitespace-pre-wrap">{inspect(event.detail, pretty: true, limit: :infinity)}</pre>
              </details>
            </li>
          </ul>
        </div>
      </main>
    </div>
    """
  end

  attr :label, :string, required: true
  attr :value, :any, required: true

  defp kv(assigns) do
    ~H"""
    <div class="flex gap-3">
      <span class="opacity-55 w-28 shrink-0">{@label}</span>
      <span class="break-all">{@value}</span>
    </div>
    """
  end

  attr :label, :string, required: true
  attr :summary, :map, required: true

  defp inference_window(assigns) do
    ~H"""
    <div>
      <p class="uppercase tracking-wider opacity-55 text-[11px]">last {@label}</p>
      <p class="mt-1 tabular-nums">
        <span class="opacity-90">${cents_to_dollars(@summary.cost_cents)}</span>
        <span class="opacity-50">·</span>
        <span class="opacity-65">{@summary.calls} call{plural(@summary.calls)}</span>
      </p>
      <p class="opacity-55 text-[11px] tabular-nums">
        in {format_tokens(@summary.input_tokens)} ·
        out {format_tokens(@summary.output_tokens)}
      </p>
      <ul :if={@summary.by_model != []} class="mt-2 space-y-0.5 text-[11px]">
        <li :for={m <- @summary.by_model} class="flex justify-between opacity-75">
          <span class="opacity-65">{m.model}</span>
          <span class="tabular-nums">${cents_to_dollars(m.cost_cents)}</span>
        </li>
      </ul>
    </div>
    """
  end

  defp cents_to_dollars(cents) when is_integer(cents) do
    :erlang.float_to_binary(cents / 100, decimals: 2)
  end

  defp format_tokens(n) when is_integer(n) and n >= 1_000_000,
    do: :erlang.float_to_binary(n / 1_000_000, decimals: 1) <> "M"

  defp format_tokens(n) when is_integer(n) and n >= 1_000,
    do: :erlang.float_to_binary(n / 1_000, decimals: 1) <> "K"

  defp format_tokens(n) when is_integer(n), do: Integer.to_string(n)

  defp plural(1), do: ""
  defp plural(_), do: "s"

  attr :command, :string, required: true
  slot :inner_block, required: true

  defp cmd(assigns) do
    ~H"""
    <li>
      <code class="bg-base-200/60 border border-base-content/10 rounded px-2 py-0.5 text-[11px] break-all select-all">
        {@command}
      </code>
      <span class="ml-2 opacity-65">— {render_slot(@inner_block)}</span>
    </li>
    """
  end

  defp format_at_full(nil), do: "(never)"
  defp format_at_full(%DateTime{} = dt), do: Calendar.strftime(dt, "%Y-%m-%d %H:%M:%S UTC")

  defp kind_border(:chat_user_message), do: "border-info"
  defp kind_border(:chat_assistant_reply), do: "border-success"
  defp kind_border(:chat_error), do: "border-error"
  defp kind_border(:lifecycle), do: "border-warning"
  defp kind_border(:pairing), do: "border-secondary"
  defp kind_border(:exec), do: "border-base-content/30"
  defp kind_border(_), do: "border-base-content/20"

  defp kind_text(:chat_user_message), do: "text-info"
  defp kind_text(:chat_assistant_reply), do: "text-success"
  defp kind_text(:chat_error), do: "text-error"
  defp kind_text(:lifecycle), do: "text-warning"
  defp kind_text(:pairing), do: "text-secondary"
  defp kind_text(_), do: "opacity-65"

  defp format_at(%DateTime{} = at) do
    Calendar.strftime(at, "%H:%M:%S")
  end

  defp format_at(_), do: "?"
end
