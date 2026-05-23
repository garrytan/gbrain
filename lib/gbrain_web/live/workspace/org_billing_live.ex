defmodule GBrainWeb.Workspace.OrgBillingLive do
  @moduledoc """
  Customer-facing billing page at `/workspace/orgs/:org_id/billing`.

  What an org member sees:

    - Their credit balance (rolls over) + an "Add credits" button that
      starts a one-time Stripe Checkout for a \$100 pack.
    - The auto-recharge toggle + low-balance threshold (in dollars).
      Toggle persists immediately on change.
    - A "Manage subscription" link that bounces them through the
      Stripe Customer Portal (update card, view invoices, cancel).
    - For each brain in the org: this cycle's allowance + remaining,
      reset date.
    - The org's recent credit deposits + refunds. Inference
      consumption is shown per-brain on the brain page; this list
      shows money in, not money out.

  No internal jargon in copy. The customer sees "credits", "allowance",
  "auto-recharge". Schema names (customer_credits_cents, allowance_periods)
  never appear on screen.
  """

  use GBrainWeb, :live_view

  alias GBrain.Credits.{AllowancePeriod, CreditTransaction}
  alias GBrain.Harnesses
  alias GBrain.Orgs
  alias GBrain.Repo
  alias GBrainWeb.Workspace.Layout

  import Ecto.Query
  import GBrainWeb.Workspace.UI

  @impl true
  def mount(%{"org_id" => org_id_str}, _session, socket) do
    user = socket.assigns[:current_user]

    org =
      case Integer.parse(org_id_str) do
        {id, ""} -> Orgs.get(id)
        _ -> nil
      end

    cond do
      is_nil(user) ->
        {:ok,
         socket
         |> put_flash(:error, "Sign in to view your billing.")
         |> redirect(to: ~p"/")}

      is_nil(org) ->
        {:ok,
         socket
         |> put_flash(:error, "Workspace not found.")
         |> redirect(to: ~p"/workspace")}

      not Orgs.member?(org, user) ->
        {:ok,
         socket
         |> put_flash(:error, "You don't have access to that workspace.")
         |> redirect(to: ~p"/workspace")}

      true ->
        {:ok, assign_state(socket, org, user)}
    end
  end

  defp assign_state(socket, org, user) do
    socket
    |> assign(:page_title, "#{org.name} — Billing")
    |> assign(:user, user)
    |> assign(:org, org)
    |> assign(:current_user_is_admin?, Orgs.admin?(org, user))
    |> assign(:brain_lines, brain_lines_for_org(org.id))
    |> assign(:recent_transactions, recent_transactions(org.id))
    |> assign(:threshold_input, dollars_string(org.auto_recharge_below_cents))
  end

  @impl true
  def handle_event("toggle_auto_recharge", _params, socket) do
    new_value = !socket.assigns.org.auto_recharge_enabled

    {:ok, org} =
      socket.assigns.org
      |> Ecto.Changeset.change(auto_recharge_enabled: new_value)
      |> Repo.update()

    {:noreply, assign(socket, :org, org)}
  end

  @impl true
  def handle_event("update_threshold", %{"threshold_dollars" => str}, socket) do
    case parse_dollars(str) do
      {:ok, cents} ->
        {:ok, org} =
          socket.assigns.org
          |> Ecto.Changeset.change(auto_recharge_below_cents: cents)
          |> Repo.update()

        {:noreply,
         socket
         |> assign(:org, org)
         |> assign(:threshold_input, dollars_string(cents))
         |> put_flash(:info, "Auto-recharge threshold saved.")}

      :error ->
        {:noreply, put_flash(socket, :error, "Enter a whole-dollar amount.")}
    end
  end

  # ── data helpers ────────────────────────────────────────────────────

  defp brain_lines_for_org(org_id) do
    harnesses = Harnesses.list_for_org(%Orgs.Org{id: org_id})

    now = DateTime.utc_now()

    Enum.map(harnesses, fn harness ->
      ent = Repo.get_by(GBrain.Harnesses.Entitlement, harness_id: harness.id)

      period =
        ent &&
          from(p in AllowancePeriod,
            where:
              p.entitlement_id == ^ent.id and
                p.period_start_at <= ^now and
                p.period_end_at > ^now,
            order_by: [desc: p.period_start_at],
            limit: 1
          )
          |> Repo.one()

      %{harness: harness, period: period}
    end)
  end

  defp recent_transactions(org_id) do
    from(t in CreditTransaction,
      where: t.org_id == ^org_id,
      order_by: [desc: t.inserted_at],
      limit: 20
    )
    |> Repo.all()
  end

  # ── formatters ──────────────────────────────────────────────────────

  defp dollars_string(cents) when is_integer(cents), do: Integer.to_string(div(cents, 100))

  defp parse_dollars(str) when is_binary(str) do
    str = String.trim(str)

    case Integer.parse(str) do
      {n, ""} when n >= 0 -> {:ok, n * 100}
      _ -> :error
    end
  end

  defp parse_dollars(_), do: :error

  defp dollars(cents) when is_integer(cents) do
    sign = if cents < 0, do: "-", else: ""
    abs = abs(cents)

    "#{sign}$#{div(abs, 100)}.#{rem(abs, 100) |> Integer.to_string() |> String.pad_leading(2, "0")}"
  end

  defp dollars(_), do: "$0.00"

  defp kind_label("purchased"), do: "Credits added"
  defp kind_label("auto_recharged"), do: "Auto-recharged"
  defp kind_label("admin_grant"), do: "Granted"
  defp kind_label("refunded"), do: "Refunded"
  defp kind_label(other), do: other

  defp ago(%DateTime{} = dt) do
    diff = DateTime.diff(DateTime.utc_now(), dt, :second)

    cond do
      diff < 60 -> "just now"
      diff < 3600 -> "#{div(diff, 60)}m ago"
      diff < 86_400 -> "#{div(diff, 3600)}h ago"
      true -> "#{div(diff, 86_400)}d ago"
    end
  end

  # ── render ──────────────────────────────────────────────────────────

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh flex flex-col">
      <Layout.header
        current_user={@user}
        current_org={@org}
        current_user_is_admin?={@current_user_is_admin?}
        current_membership={@current_membership}
        other_memberships={@other_memberships}
      />

      <main id="main-content" class="flex-1 max-w-5xl mx-auto w-full px-6 pt-12 pb-16">
        <.page_header
          eyebrow={@org.name}
          eyebrow_navigate={~p"/workspace/orgs/#{@org.id}"}
          title="Billing"
        >
          <:subtitle>Credits, auto-recharge, subscription.</:subtitle>
        </.page_header>

        <section class="mt-10 grid grid-cols-1 md:grid-cols-[1fr_auto] gap-6 items-start">
          <div>
            <p class="text-sm tracking-[0.18em] uppercase opacity-60">Credits</p>
            <p class="display text-5xl tracking-tight mt-2">
              {dollars(@org.customer_credits_cents)}
            </p>
            <p class="mt-2 text-sm text-base-content/65">
              Rolls forward each cycle. Used after your monthly allowance runs out.
            </p>
          </div>
          <form action={~p"/checkout/credit-pack"} method="post">
            <input
              type="hidden"
              name="_csrf_token"
              value={Plug.CSRFProtection.get_csrf_token()}
            />
            <.primary_button>Add $100 credits</.primary_button>
          </form>
        </section>

        <section class="mt-12" aria-labelledby="auto-recharge-heading">
          <h2 id="auto-recharge-heading" class="display text-xl tracking-tight">Auto-recharge</h2>
          <p class="mt-1 text-sm text-base-content/65 max-w-prose">
            When your credit balance drops below this amount, we'll automatically
            buy another $100 on your saved card. Turn off if you'd rather we
            pause your brain instead.
          </p>

          <div class="mt-5 flex flex-col sm:flex-row gap-6 sm:items-end">
            <div>
              <p class="text-sm text-base-content/55 mb-1">Status</p>
              <button
                type="button"
                phx-click="toggle_auto_recharge"
                aria-pressed={"#{@org.auto_recharge_enabled}"}
                class={[
                  "min-h-[44px] px-5 rounded-full border text-sm font-medium transition-colors",
                  if(@org.auto_recharge_enabled,
                    do: "bg-base-content text-base-100 border-base-content",
                    else: "border-base-content/30 text-base-content hover:border-base-content/60"
                  )
                ]}
              >
                {if @org.auto_recharge_enabled,
                  do: "On — recharge automatically",
                  else: "Off — pause when out"}
              </button>
            </div>

            <form
              phx-submit="update_threshold"
              class="flex items-end gap-3"
            >
              <div>
                <label for="threshold_input" class="block text-sm text-base-content/55 mb-1">
                  Recharge when below
                </label>
                <div class="flex items-center gap-2">
                  <span class="text-base text-base-content/65">$</span>
                  <input
                    type="text"
                    id="threshold_input"
                    name="threshold_dollars"
                    value={@threshold_input}
                    inputmode="numeric"
                    class="block w-24 rounded-md border border-base-content/20 bg-base-100 px-3 py-2 text-base focus:border-base-content/55 focus:outline-none focus:ring-1 focus:ring-base-content/20"
                  />
                </div>
              </div>
              <.primary_button>Save</.primary_button>
            </form>
          </div>

          <%= if @org.credit_frozen do %>
            <p class="mt-4 text-sm text-error">
              Credit operations are paused on this workspace {if @org.credit_frozen_reason,
                do: "(#{@org.credit_frozen_reason})",
                else: ""}.
              Contact support to clear.
            </p>
          <% end %>
        </section>

        <section class="mt-12" aria-labelledby="brains-heading">
          <h2 id="brains-heading" class="display text-xl tracking-tight">Brain allowances</h2>
          <p class="mt-1 text-sm text-base-content/65">
            Each brain gets a monthly allowance that resets every cycle.
          </p>

          <ul class="mt-5 divide-y divide-base-content/10 border-t border-b border-base-content/10">
            <li
              :for={%{harness: h, period: p} <- @brain_lines}
              class="py-4 grid grid-cols-[1fr_auto] gap-x-6 items-baseline"
            >
              <div>
                <p class="display text-lg leading-tight">{h.name}</p>
                <p class="text-sm text-base-content/55 mt-0.5">
                  <%= cond do %>
                    <% is_nil(p) -> %>
                      Not active this cycle.
                    <% p.allowance_cents == 0 -> %>
                      No allowance configured.
                    <% true -> %>
                      Resets {Calendar.strftime(p.period_end_at, "%b %-d")}.
                  <% end %>
                </p>
              </div>
              <div class="text-right tabular-nums">
                <%= if p do %>
                  <p class="display text-lg">
                    {dollars(p.allowance_cents - p.consumed_cents)}
                    <span class="text-base-content/55">/ {dollars(p.allowance_cents)}</span>
                  </p>
                <% else %>
                  <p class="text-sm text-base-content/55">—</p>
                <% end %>
              </div>
            </li>
            <li :if={@brain_lines == []} class="py-4 text-sm text-base-content/55">
              No brains in this workspace yet.
            </li>
          </ul>
        </section>

        <section class="mt-12" aria-labelledby="activity-heading">
          <h2 id="activity-heading" class="display text-xl tracking-tight">Recent activity</h2>
          <p class="mt-1 text-sm text-base-content/65">
            Money in. Per-brain spending is on each brain's page.
          </p>

          <ul class="mt-5 divide-y divide-base-content/10 border-t border-b border-base-content/10">
            <li
              :for={t <- @recent_transactions}
              class="py-3 grid grid-cols-[1fr_auto] gap-x-6 items-baseline"
            >
              <div>
                <p class="text-base">{kind_label(t.kind)}</p>
                <p class="text-xs text-base-content/55 mt-0.5">{ago(t.inserted_at)}</p>
              </div>
              <p class="display text-base tabular-nums">{dollars(t.amount_cents)}</p>
            </li>
            <li :if={@recent_transactions == []} class="py-4 text-sm text-base-content/55">
              No credit deposits or refunds yet.
            </li>
          </ul>
        </section>

        <section class="mt-12">
          <.tertiary_link navigate={~p"/billing/portal"}>
            Manage subscription on Stripe →
          </.tertiary_link>
        </section>
      </main>
    </div>
    """
  end
end
