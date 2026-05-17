defmodule GBrainWeb.Admin.IndexLive do
  @moduledoc """
  Operator-facing index for the `/admin` section. One entry per
  admin surface with a live count next to each so the dashboard
  itself tells you what's going on without making you click in.

  Terminal-flavored (font-mono, no chrome). Matches the existing
  admin pages, not the editorial workspace style.
  """

  use GBrainWeb, :live_view

  import Ecto.Query

  alias GBrain.{Accounts, Customers, Inference, Orgs, Repo, Waitlist}
  alias GBrain.Harnesses.Harness
  alias GBrain.Promos.PromoLink

  @impl true
  def mount(_params, _session, socket) do
    counts = load_counts()

    inference_24h_cents = Inference.Reports.hot(twenty_four_hours_ago()) |> sum_cost()

    {:ok,
     socket
     |> assign(:page_title, "admin")
     |> assign(:counts, counts)
     |> assign(:inference_24h_cents, inference_24h_cents)}
  end

  defp twenty_four_hours_ago, do: DateTime.add(DateTime.utc_now(), -86_400, :second)

  defp sum_cost(rows), do: Enum.reduce(rows, 0, fn r, acc -> acc + r.cost_cents end)

  defp load_counts do
    %{
      harnesses: Repo.aggregate(Harness, :count, :id),
      users: Repo.aggregate(Accounts.User, :count, :id),
      orgs: Repo.aggregate(Orgs.Org, :count, :id),
      byok_keys: Customers.count_with_byok(),
      promos_total: Repo.aggregate(PromoLink, :count, :id),
      promos_unredeemed:
        Repo.aggregate(
          from(p in PromoLink, where: is_nil(p.redeemed_by_user_id)),
          :count,
          :id
        ),
      waitlist_pending: Waitlist.list_by_status(:pending) |> length()
    }
  end

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh bg-base-100 text-base-content font-mono">
      <header class="border-b border-base-content/15 px-6 py-4">
        <h1 class="text-lg">admin</h1>
        <p class="text-xs opacity-55 mt-1">
          operator surface · {Map.get(@counts, :users)} users · {Map.get(@counts, :orgs)} orgs
        </p>
      </header>

      <main id="main-content" class="p-6">
        <ul class="text-sm divide-y divide-base-content/10 max-w-3xl">
          <.entry
            href={~p"/admin/harnesses"}
            label="harnesses"
            stat={"#{@counts.harnesses} total"}
            description="every brain in the system, with status + activity link"
          />
          <.entry
            href={~p"/admin/inference"}
            label="inference"
            stat={"$#{cents_to_dollars(@inference_24h_cents)} in last 24h"}
            description="upstream token spend per consumer, hot list, shutoff state"
          />
          <.entry
            href={~p"/admin/fleet"}
            label="fleet"
            stat="machine health snapshot"
            description="machine-level health across the fleet, regardless of harness"
          />
          <.entry
            href={~p"/admin/invites"}
            label="invites"
            stat={"#{@counts.promos_unredeemed} unredeemed / #{@counts.promos_total} total"}
            description="bulk-mint gratis promo links + send emails"
          />
          <.entry
            href={~p"/admin/waitlist"}
            label="waitlist"
            stat={"#{@counts.waitlist_pending} pending"}
            description="approve / decline signups when the waitlist gate is on"
          />
        </ul>

        <p class="mt-12 text-[10px] uppercase tracking-wider opacity-40">
          {@counts.byok_keys} BYOK keys on file · {DateTime.utc_now()
          |> Calendar.strftime("%Y-%m-%d %H:%M UTC")}
        </p>
      </main>
    </div>
    """
  end

  attr :href, :string, required: true
  attr :label, :string, required: true
  attr :stat, :string, required: true
  attr :description, :string, required: true

  defp entry(assigns) do
    ~H"""
    <li>
      <.link
        navigate={@href}
        class="flex items-baseline gap-6 py-3 hover:bg-base-content/5 transition-colors"
      >
        <span class="w-28 shrink-0 opacity-80">{@label}</span>
        <span class="flex-1 opacity-55 text-xs">{@description}</span>
        <span class="text-xs opacity-70">{@stat}</span>
        <span class="opacity-40">→</span>
      </.link>
    </li>
    """
  end

  defp cents_to_dollars(cents) when is_integer(cents) do
    :erlang.float_to_binary(cents / 100, decimals: 2)
  end
end
