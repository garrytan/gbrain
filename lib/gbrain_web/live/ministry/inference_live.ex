defmodule GBrainWeb.Ministry.InferenceLive do
  @moduledoc """
  Inference metering across all consumers. The page is built around
  one distinction operators actually care about: which cost came out
  of *our* pocket (platform key) versus the customer's pocket (customer
  key the proxy swapped in).

  Classification is authoritative: every `inference_usage` row carries
  `paid_by_org_id` (NULL = the env system key paid; populated = that
  org's customer key paid). Stamped at write time. No retroactive
  reclassification when keys rotate or get revoked.

  Read-only snapshot. Refresh via the button; no live updates because
  operator dashboards benefit from a stable picture you can scroll
  without rows shifting under you.
  """

  use GBrainWeb, :live_view

  import Ecto.Query

  alias GBrain.Repo
  alias GBrain.Harnesses.{Entitlement, Harness}
  alias GBrain.Inference.{Pricing, Reports}

  import GBrainWeb.MinistryChrome, only: [chrome: 1]
  import GBrainWeb.MinistryComponents

  @windows [
    {"24h", 86_400},
    {"7d", 7 * 86_400},
    {"30d", 30 * 86_400}
  ]

  @impl true
  def mount(_params, _session, socket) do
    {:ok, socket |> assign(:page_title, "admin · inference") |> reload()}
  end

  @impl true
  def handle_event("refresh", _params, socket) do
    {:noreply, reload(socket)}
  end

  defp reload(socket) do
    now = DateTime.utc_now()

    windows =
      Enum.map(@windows, fn {label, secs} ->
        since = DateTime.add(now, -secs, :second)
        per_harness = Reports.by_harness(since)
        totals = totals_for(per_harness)

        %{
          label: label,
          since: since,
          totals: totals,
          per_harness: Enum.take(per_harness, 15)
        }
      end)

    harness_index =
      windows
      |> Enum.flat_map(& &1.per_harness)
      |> Enum.map(& &1.harness_id)
      |> Enum.uniq()
      |> load_harnesses_by_id()

    shutoff = list_shutoffs() |> attach_harness_names()

    socket
    |> assign(:windows, windows)
    |> assign(:harness_index, harness_index)
    |> assign(:shutoff, shutoff)
    |> assign(:pricing, Pricing.all())
  end

  defp totals_for(rows) do
    Enum.reduce(rows, %{platform_cents: 0, customer_cents: 0, calls: 0}, fn r, acc ->
      %{
        platform_cents: acc.platform_cents + r.platform_cents,
        customer_cents: acc.customer_cents + r.customer_cents,
        calls: acc.calls + r.calls
      }
    end)
  end

  defp load_harnesses_by_id([]), do: %{}

  defp load_harnesses_by_id(ids) do
    from(h in Harness, where: h.id in ^ids, select: {h.id, h.name})
    |> Repo.all()
    |> Map.new()
  end

  defp list_shutoffs do
    from(e in Entitlement,
      where: not is_nil(e.inference_shutoff_at),
      order_by: [desc: e.inference_shutoff_at],
      limit: 25
    )
    |> Repo.all()
  end

  defp attach_harness_names([]), do: []

  defp attach_harness_names(entitlements) do
    ids = Enum.map(entitlements, & &1.harness_id)
    names = load_harnesses_by_id(ids)

    Enum.map(entitlements, fn e ->
      %{
        harness_id: e.harness_id,
        name: Map.get(names, e.harness_id, "—"),
        shutoff_at: e.inference_shutoff_at,
        reason: e.inference_shutoff_reason
      }
    end)
  end

  @impl true
  def render(assigns) do
    ~H"""
    <.chrome
      section={:inference}
      page_title="inference"
      page_subtitle="who's paying for what. platform is our money. customer is theirs. dollar totals are computed from the hardcoded rate snapshot below."
    >
      <:actions>
        <button
          phx-click="refresh"
          class="text-sm uppercase tracking-[0.18em] text-base-content/65 hover:text-base-content underline underline-offset-4 decoration-base-content/25 hover:decoration-base-content/60 transition-colors min-h-[44px] px-2"
        >
          refresh
        </button>
      </:actions>

      <.page_body class="space-y-12">
        <aside
          role="note"
          aria-label="Pricing source"
          class="border border-warning/30 bg-warning/10 text-warning rounded-lg px-4 py-3 text-sm"
        >
          <p class="font-medium tracking-[0.04em]">
            Dollar amounts on this page are estimates from a hardcoded rate snapshot.
          </p>
          <p class="mt-1 text-base-content/80">
            Rates live in <code class="font-mono text-xs">lib/gbrain/inference/pricing.ex</code>
            and update by PR. See
            <a href="#pricing-heading" class="underline underline-offset-2">
              pricing reference
            </a>
            below for what we're computing against and when each rate was last verified.
            Provider invoices may differ.
          </p>
        </aside>

        <section aria-labelledby="totals-heading">
          <.section_header
            id="totals-heading"
            title="totals"
            hint="platform = out of our pockets · customer = out of theirs"
          />

          <.data_table>
            <:head>
              <th class="text-left font-normal py-2 pr-8">window</th>
              <th class="text-right font-normal py-2 px-4">platform</th>
              <th class="text-right font-normal py-2 px-4">customer</th>
              <th class="text-right font-normal py-2 px-4 text-base-content/40">total</th>
              <th class="text-right font-normal py-2 pl-4">calls</th>
            </:head>
            <:body>
              <tr :for={w <- @windows} class="border-b border-base-content/5">
                <td class="py-3 pr-8 uppercase tracking-[0.18em] text-base-content/70">
                  last {w.label}
                </td>
                <.currency_cell
                  amount={w.totals.platform_cents}
                  accent_when_nonzero={:warning}
                  class="py-3 px-4"
                />
                <.currency_cell amount={w.totals.customer_cents} class="py-3 px-4" />
                <td class="text-right py-3 px-4 tabular-nums text-base-content/45">
                  ${cents_to_dollars(w.totals.platform_cents + w.totals.customer_cents)}
                </td>
                <td class="text-right py-3 pl-4 tabular-nums text-base-content/70">
                  {w.totals.calls}
                </td>
              </tr>
            </:body>
          </.data_table>
        </section>

        <section :for={w <- @windows} aria-label={"per-brain spend, last #{w.label}"}>
          <.section_header title="per brain" hint={"last #{w.label}"} />

          <.empty :if={w.per_harness == []} msg="No inference in this window." />

          <.data_table :if={w.per_harness != []}>
            <:head>
              <th class="text-left font-normal py-2 w-24">harness</th>
              <th class="text-left font-normal py-2">name</th>
              <th class="text-left font-normal py-2 w-20">billed</th>
              <th class="text-right font-normal py-2 w-20">calls</th>
              <th class="text-right font-normal py-2 w-24 px-3">platform</th>
              <th class="text-right font-normal py-2 w-24 px-3">customer</th>
              <th class="py-2 w-24"></th>
            </:head>
            <:body>
              <tr :for={row <- w.per_harness} class="hover:bg-base-content/5">
                <td class="py-2 text-base-content/80 tabular-nums">#{row.harness_id}</td>
                <td class="py-2 text-base-content/80">
                  {harness_name(@harness_index, row.harness_id)}
                </td>
                <td class="py-2">
                  <.badge
                    tone={if row.customer_paid?, do: :muted, else: :warning}
                    label={if row.customer_paid?, do: "customer", else: "platform"}
                  />
                </td>
                <td class="text-right py-2 text-base-content/70 tabular-nums">
                  {row.calls}
                </td>
                <.currency_cell amount={row.platform_cents} accent_when_nonzero={:warning} />
                <.currency_cell amount={row.customer_cents} />
                <td class="py-2 text-right">
                  <.link
                    navigate={~p"/ministry/harnesses/#{row.harness_id}/activity"}
                    class="text-base-content/70 hover:text-base-content underline underline-offset-4 decoration-base-content/25 hover:decoration-base-content/60 transition-colors"
                  >
                    activity →
                  </.link>
                </td>
              </tr>
            </:body>
          </.data_table>
        </section>

        <section aria-labelledby="pricing-heading">
          <.section_header
            id="pricing-heading"
            title="pricing reference"
            hint="hardcoded rates · update via PR to lib/gbrain/inference/pricing.ex"
          />
          <p class="text-sm text-base-content/55 mb-4 max-w-prose">
            Every dollar figure above is computed against these rates. Each row's
            <span class="font-medium">last verified</span>
            is the date someone last checked the provider's pricing page. If it
            looks stale, that's the signal to PR an update. Provider invoices may
            differ slightly from these figures.
          </p>

          <.data_table>
            <:head>
              <th class="text-left font-normal py-2">provider</th>
              <th class="text-left font-normal py-2">model</th>
              <th class="text-right font-normal py-2 px-3">input</th>
              <th class="text-right font-normal py-2 px-3">output</th>
              <th class="text-right font-normal py-2 px-3">cache read</th>
              <th class="text-right font-normal py-2 px-3">cache write</th>
              <th class="text-right font-normal py-2">last verified</th>
            </:head>
            <:body>
              <tr
                :for={{provider, model, rate} <- @pricing}
                class="border-b border-base-content/5"
              >
                <td class="py-2 text-base-content/80">{provider}</td>
                <td class="py-2 text-base-content/80 tabular-nums">{model}</td>
                <td class="py-2 px-3 text-right tabular-nums text-base-content/70">
                  {rate_cell(rate.input_cents_per_million)}
                </td>
                <td class="py-2 px-3 text-right tabular-nums text-base-content/70">
                  {rate_cell(rate.output_cents_per_million)}
                </td>
                <td class="py-2 px-3 text-right tabular-nums text-base-content/70">
                  {rate_cell(rate.cache_read_cents_per_million)}
                </td>
                <td class="py-2 px-3 text-right tabular-nums text-base-content/70">
                  {rate_cell(rate.cache_write_cents_per_million)}
                </td>
                <td class={[
                  "py-2 text-right tabular-nums",
                  if(stale?(rate.last_verified),
                    do: "text-warning",
                    else: "text-base-content/70"
                  )
                ]}>
                  {Calendar.strftime(rate.last_verified, "%Y-%m-%d")}
                </td>
              </tr>
            </:body>
          </.data_table>
        </section>

        <section aria-labelledby="shutoffs-heading">
          <.section_header id="shutoffs-heading" title="shutoffs" />

          <.empty :if={@shutoff == []} msg="No harnesses are shut off." />

          <.data_table :if={@shutoff != []}>
            <:head>
              <th class="text-left font-normal py-2">harness</th>
              <th class="text-left font-normal py-2">name</th>
              <th class="text-left font-normal py-2">shut off at</th>
              <th class="text-left font-normal py-2">reason</th>
            </:head>
            <:body>
              <tr :for={s <- @shutoff} class="hover:bg-base-content/5">
                <td class="py-2 text-base-content/80 tabular-nums">#{s.harness_id}</td>
                <td class="py-2 text-base-content/80">{s.name}</td>
                <td class="py-2 text-base-content/70 tabular-nums">
                  {format_dt(s.shutoff_at)}
                </td>
                <td class="py-2 text-base-content/70">{s.reason || "—"}</td>
              </tr>
            </:body>
          </.data_table>
        </section>
      </.page_body>
    </.chrome>
    """
  end

  defp harness_name(index, harness_id) when is_integer(harness_id),
    do: Map.get(index, harness_id, "—")

  defp cents_to_dollars(cents) when is_integer(cents) do
    :erlang.float_to_binary(cents / 100, decimals: 2)
  end

  defp format_dt(%DateTime{} = dt),
    do: Calendar.strftime(dt, "%Y-%m-%d %H:%M UTC")

  defp format_dt(_), do: "—"

  # Rate display: "$3.00 / 1M" — keeps the column scannable while
  # making the unit explicit. `nil` means "this model doesn't have
  # this token bucket" (e.g. embeddings have no output_tokens).
  defp rate_cell(nil), do: "—"

  defp rate_cell(cents_per_million) when is_integer(cents_per_million) do
    "$#{:erlang.float_to_binary(cents_per_million / 100, decimals: 2)} / 1M"
  end

  # A rate older than 90 days is suspicious — providers usually
  # adjust pricing on that cadence. Render in warning color so it
  # nudges an operator to check the source page.
  defp stale?(%Date{} = verified) do
    Date.diff(Date.utc_today(), verified) > 90
  end
end
