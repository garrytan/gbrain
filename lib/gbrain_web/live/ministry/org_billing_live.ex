defmodule GBrainWeb.Ministry.OrgBillingLive do
  @moduledoc """
  Operator-side per-org billing view. Mirrors the customer-facing
  `/workspace/orgs/:id/billing` page but with operator data the
  customer doesn't see:

    - The full credit_transactions ledger with `kind`, `source`,
      `stripe_payment_intent_id`, `idempotency_key` — what the
      customer sees is just "Credits added — $100 — 2h ago"; we see
      "purchased — stripe_checkout — pi_abc123 — pi:pi_abc123".
    - Per-brain allowance periods listed back N cycles (not just the
      current one).
    - Last 14 days of inference_daily rollup per brain.
    - Fraud-hold + credit-frozen state with raw timestamps + reasons.

  No mutating actions live here (grant / freeze / unfreeze are mix
  tasks — `mix gbrain.billing.{grant,freeze,unfreeze} ORG=<id>`).
  Read-only by design: ops actions on customer billing should have a
  shell-history audit trail, not a hidden click-through.
  """
  use GBrainWeb, :live_view

  alias GBrain.Credits.{AllowancePeriod, CreditTransaction}
  alias GBrain.Harnesses
  alias GBrain.Inference.Daily
  alias GBrain.Orgs
  alias GBrain.Repo

  import Ecto.Query

  @impl true
  def mount(%{"org_id" => org_id_str}, _session, socket) do
    case Integer.parse(org_id_str) do
      {id, ""} ->
        org = Orgs.get(id)

        if org do
          {:ok, assign_state(socket, org)}
        else
          {:ok, socket |> put_flash(:error, "Org not found.") |> redirect(to: ~p"/ministry")}
        end

      _ ->
        {:ok, socket |> put_flash(:error, "Bad org id.") |> redirect(to: ~p"/ministry")}
    end
  end

  defp assign_state(socket, org) do
    socket
    |> assign(:page_title, "Ministry — billing — #{org.name}")
    |> assign(:org, org)
    |> assign(:transactions, list_transactions(org.id))
    |> assign(:brain_blocks, brain_blocks(org.id))
  end

  defp list_transactions(org_id) do
    from(t in CreditTransaction,
      where: t.org_id == ^org_id,
      order_by: [desc: t.inserted_at],
      limit: 50
    )
    |> Repo.all()
  end

  defp brain_blocks(org_id) do
    harnesses = Harnesses.list_for_org(%Orgs.Org{id: org_id})

    Enum.map(harnesses, fn h ->
      ent = Repo.get_by(GBrain.Harnesses.Entitlement, harness_id: h.id)

      periods =
        if ent do
          from(p in AllowancePeriod,
            where: p.entitlement_id == ^ent.id,
            order_by: [desc: p.period_start_at],
            limit: 12
          )
          |> Repo.all()
        else
          []
        end

      cutoff = Date.utc_today() |> Date.add(-14)

      daily =
        if ent do
          from(d in Daily,
            where: d.entitlement_id == ^ent.id and d.date >= ^cutoff,
            order_by: [desc: d.date]
          )
          |> Repo.all()
        else
          []
        end

      %{harness: h, entitlement: ent, periods: periods, daily: daily}
    end)
  end

  # ── formatters ──────────────────────────────────────────────────────

  defp dollars(cents) when is_integer(cents) do
    sign = if cents < 0, do: "-", else: ""
    abs = abs(cents)

    "#{sign}$#{div(abs, 100)}.#{rem(abs, 100) |> Integer.to_string() |> String.pad_leading(2, "0")}"
  end

  defp dollars(_), do: "$0.00"

  # ── render ──────────────────────────────────────────────────────────

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh flex flex-col">
      <main id="main-content" class="flex-1 max-w-6xl mx-auto w-full px-4 sm:px-6 pt-6 sm:pt-8 pb-16">
        <p class="text-xs tracking-[0.2em] uppercase opacity-60">Ministry · billing</p>
        <h1 class="display text-4xl tracking-tight mt-2">{@org.name}</h1>
        <p class="mt-2 text-sm text-base-content/65">
          Org #{@org.id}. Read-only — grants / freezes / unfreezes go through mix tasks.
        </p>

        <section class="mt-10 grid grid-cols-1 md:grid-cols-3 gap-6">
          <div>
            <p class="text-sm tracking-[0.18em] uppercase opacity-60">Customer credits</p>
            <p class="display text-3xl mt-1 tabular-nums">{dollars(@org.customer_credits_cents)}</p>
          </div>
          <div>
            <p class="text-sm tracking-[0.18em] uppercase opacity-60">Auto-recharge</p>
            <p class="mt-1 text-base">
              {if @org.auto_recharge_enabled,
                do: "On — at #{dollars(@org.auto_recharge_below_cents)}",
                else: "Off"}
            </p>
          </div>
          <div>
            <p class="text-sm tracking-[0.18em] uppercase opacity-60">Status</p>
            <%= cond do %>
              <% @org.credit_frozen -> %>
                <p class="mt-1 text-base text-error">
                  Frozen: {@org.credit_frozen_reason || "(no reason)"}
                </p>
              <% @org.fraud_hold_until && DateTime.compare(DateTime.utc_now(), @org.fraud_hold_until) == :lt -> %>
                <p class="mt-1 text-base">
                  Fraud hold until {Calendar.strftime(@org.fraud_hold_until, "%b %-d %H:%M UTC")}
                </p>
              <% true -> %>
                <p class="mt-1 text-base">Clear.</p>
            <% end %>
          </div>
        </section>

        <section class="mt-12" aria-labelledby="ministry-tx">
          <h2 id="ministry-tx" class="display text-xl tracking-tight">
            credit_transactions (last 50)
          </h2>
          <table class="mt-4 w-full text-sm">
            <thead class="text-left text-base-content/55 text-xs uppercase tracking-wider">
              <tr>
                <th class="py-2 pr-4">When</th>
                <th class="py-2 pr-4">Kind</th>
                <th class="py-2 pr-4 text-right">Amount</th>
                <th class="py-2 pr-4">Source</th>
                <th class="py-2 pr-4">PaymentIntent</th>
                <th class="py-2">Idempotency key</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-base-content/10">
              <tr :for={t <- @transactions}>
                <td class="py-2 pr-4 tabular-nums">
                  {Calendar.strftime(t.inserted_at, "%Y-%m-%d %H:%M")}
                </td>
                <td class="py-2 pr-4">{t.kind}</td>
                <td class="py-2 pr-4 text-right tabular-nums">{dollars(t.amount_cents)}</td>
                <td class="py-2 pr-4">{t.source}</td>
                <td class="py-2 pr-4 font-mono text-xs">{t.stripe_payment_intent_id || "—"}</td>
                <td class="py-2 font-mono text-xs">{t.idempotency_key}</td>
              </tr>
              <tr :if={@transactions == []}>
                <td colspan="6" class="py-3 text-base-content/55">No transactions yet.</td>
              </tr>
            </tbody>
          </table>
        </section>

        <section :for={block <- @brain_blocks} class="mt-12">
          <h2 class="display text-xl tracking-tight">
            {block.harness.name}
            <span class="text-base text-base-content/55">#{block.harness.id}</span>
          </h2>

          <p :if={is_nil(block.entitlement)} class="mt-2 text-sm text-base-content/55">
            No entitlement.
          </p>

          <div :if={block.entitlement} class="mt-5 grid grid-cols-1 lg:grid-cols-2 gap-8">
            <div>
              <p class="text-xs tracking-[0.18em] uppercase opacity-60">Allowance periods</p>
              <table class="mt-2 w-full text-sm">
                <thead class="text-left text-base-content/55 text-xs uppercase tracking-wider">
                  <tr>
                    <th class="py-1 pr-3">Start</th>
                    <th class="py-1 pr-3 text-right">Allowance</th>
                    <th class="py-1 pr-3 text-right">Consumed</th>
                    <th class="py-1 pr-3 text-right">Remaining</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-base-content/10">
                  <tr :for={p <- block.periods}>
                    <td class="py-1 pr-3 tabular-nums">
                      {Calendar.strftime(p.period_start_at, "%Y-%m-%d")}
                    </td>
                    <td class="py-1 pr-3 text-right tabular-nums">{dollars(p.allowance_cents)}</td>
                    <td class="py-1 pr-3 text-right tabular-nums">{dollars(p.consumed_cents)}</td>
                    <td class="py-1 pr-3 text-right tabular-nums">
                      {dollars(p.allowance_cents - p.consumed_cents)}
                    </td>
                  </tr>
                  <tr :if={block.periods == []}>
                    <td colspan="4" class="py-2 text-base-content/55">No periods yet.</td>
                  </tr>
                </tbody>
              </table>
            </div>

            <div>
              <p class="text-xs tracking-[0.18em] uppercase opacity-60">
                inference_daily (last 14 days)
              </p>
              <table class="mt-2 w-full text-sm">
                <thead class="text-left text-base-content/55 text-xs uppercase tracking-wider">
                  <tr>
                    <th class="py-1 pr-3">Date</th>
                    <th class="py-1 pr-3 text-right">Cost</th>
                    <th class="py-1 pr-3 text-right">Calls</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-base-content/10">
                  <tr :for={d <- block.daily}>
                    <td class="py-1 pr-3 tabular-nums">{d.date}</td>
                    <td class="py-1 pr-3 text-right tabular-nums">{dollars(d.cost_cents)}</td>
                    <td class="py-1 pr-3 text-right tabular-nums">{d.call_count}</td>
                  </tr>
                  <tr :if={block.daily == []}>
                    <td colspan="3" class="py-2 text-base-content/55">No usage rows yet.</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </section>
      </main>
    </div>
    """
  end
end
