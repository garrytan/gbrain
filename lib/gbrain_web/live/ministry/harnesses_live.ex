defmodule GBrainWeb.Ministry.HarnessesLive do
  @moduledoc """
  Admin index across all orgs — every brain in the system, with
  status pill, 7d inference burn (platform + customer split), and a
  link into the activity tail.

  Cheap query (one row per brain + one per-harness inference rollup
  for the window). Refresh via page reload; we don't bother with
  live updates here because operator-facing dashboards benefit from
  a stable snapshot you can scroll without things shifting under
  you. The per-brain `…/activity` view is where things move in real
  time.
  """

  use GBrainWeb, :live_view

  alias GBrain.Harnesses
  alias GBrain.Harnesses.Harness
  alias GBrain.Inference.Anthropic.HarnessKey, as: AnthropicAttachment
  alias GBrain.Inference.Anthropic.Key, as: AnthropicKey
  alias GBrain.Inference.OpenAI.HarnessKey, as: OpenAIAttachment
  alias GBrain.Inference.OpenAI.Key, as: OpenAIKey
  alias GBrain.Inference.Reports
  alias GBrain.Repo
  import Ecto.Query
  import GBrainWeb.MinistryChrome, only: [chrome: 1]

  @impl true
  def mount(_params, _session, socket) do
    harnesses =
      from(b in Harness,
        order_by: [asc: b.org_id, asc: b.id],
        preload: [:entitlement, machine: :fly_detail]
      )
      |> Repo.all()

    since = DateTime.add(DateTime.utc_now(), -7 * 86_400, :second)

    burn_by_harness =
      since
      |> Reports.by_harness()
      |> Map.new(fn row -> {row.harness_id, row} end)

    harness_ids = Enum.map(harnesses, & &1.id)

    anthropic_attachments =
      load_attachments(AnthropicAttachment, :anthropic_key, harness_ids)

    openai_attachments =
      load_attachments(OpenAIAttachment, :openai_key, harness_ids)

    {:ok,
     socket
     |> assign(:page_title, "admin · agents")
     |> assign(:harnesses, harnesses)
     |> assign(:burn_by_harness, burn_by_harness)
     |> assign(:anthropic_attachments, anthropic_attachments)
     |> assign(:openai_attachments, openai_attachments)}
  end

  # One query per provider, preloading the key so the cell can show
  # custodian + hint without N+1. Indexed by harness_id.
  defp load_attachments(_schema, _preload, []), do: %{}

  defp load_attachments(schema, preload, harness_ids) do
    from(a in schema, where: a.harness_id in ^harness_ids, preload: ^[preload])
    |> Repo.all()
    |> Map.new(fn a -> {a.harness_id, a} end)
  end

  @impl true
  def render(assigns) do
    ~H"""
    <.chrome
      section={:harnesses}
      page_title="harnesses"
      page_subtitle={"#{length(@harnesses)} across all orgs · 7d burn shown"}
    >
      <div class="px-8 py-8">
        <p :if={@harnesses == []} class="text-sm text-base-content/55">
          No brains in the system.
        </p>

        <table
          :if={@harnesses != []}
          class="w-full text-sm border-separate border-spacing-y-1"
        >
          <thead class="text-sm uppercase tracking-[0.18em] text-base-content/55">
            <tr>
              <th class="text-left font-normal py-2 w-16">id</th>
              <th class="text-left font-normal py-2">name</th>
              <th class="text-left font-normal py-2 w-20">org</th>
              <th class="text-left font-normal py-2 w-24">plan</th>
              <th class="text-left font-normal py-2 w-44">inference</th>
              <th class="text-left font-normal py-2 w-32">status</th>
              <th class="text-right font-normal py-2 w-24 px-3">platform 7d</th>
              <th class="text-right font-normal py-2 w-24 px-3">customer 7d</th>
              <th class="text-right font-normal py-2 w-20 px-3">calls 7d</th>
              <th class="text-left font-normal py-2 w-24"></th>
            </tr>
          </thead>
          <tbody>
            <tr :for={harness <- @harnesses} class="hover:bg-base-content/5">
              <td class="py-2 tabular-nums text-base-content/70">{harness.id}</td>
              <td class="py-2">{harness.name}</td>
              <td class="py-2 tabular-nums text-base-content/70">{harness.org_id}</td>
              <.plan_cell entitlement={harness.entitlement} />
              <.inference_cell
                anthropic={Map.get(@anthropic_attachments, harness.id)}
                openai={Map.get(@openai_attachments, harness.id)}
              />
              <td class="py-2">
                <span class="uppercase tracking-[0.18em] text-sm">
                  {Harnesses.derive_status(harness)}
                </span>
              </td>
              <.burn_cell amount={burn_for(@burn_by_harness, harness.id, :platform_cents)} />
              <.burn_cell amount={burn_for(@burn_by_harness, harness.id, :customer_cents)} />
              <td class="py-2 px-3 text-right tabular-nums text-base-content/70">
                {calls_for(@burn_by_harness, harness.id)}
              </td>
              <td class="py-2">
                <.link
                  navigate={~p"/ministry/harnesses/#{harness.id}/activity"}
                  class="text-sm text-base-content/70 hover:text-base-content underline underline-offset-4 decoration-base-content/25 hover:decoration-base-content/60 transition-colors"
                >
                  activity →
                </.link>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </.chrome>
    """
  end

  attr :amount, :integer, required: true

  defp burn_cell(assigns) do
    ~H"""
    <td class={[
      "py-2 px-3 text-right tabular-nums",
      if(@amount == 0, do: "text-base-content/30", else: "text-base-content/80")
    ]}>
      ${cents_to_dollars(@amount)}
    </td>
    """
  end

  attr :entitlement, :any, required: true

  # Render the entitlement's plan as a short label. Paid platform
  # plans (Explorer, future tiers) get the plan's display name;
  # `bring-your-own-key` gets the short `BYOK` tag so it doesn't
  # blow up the column width. A nil `plan_id` (legacy entitlement
  # or no entitlement yet) renders as `—`, which is itself a signal
  # — Brad's "denote paid harnesses" check.
  defp plan_cell(assigns) do
    label = plan_label(assigns.entitlement)
    paid? = is_paid_plan?(assigns.entitlement)
    assigns = assigns |> assign(:label, label) |> assign(:paid?, paid?)

    ~H"""
    <td class={[
      "py-2 text-sm",
      if(@paid?, do: "text-base-content", else: "text-base-content/55")
    ]}>
      {@label}
    </td>
    """
  end

  defp plan_label(%GBrain.Harnesses.Entitlement{plan_id: "bring-your-own-key"}), do: "BYOK"

  defp plan_label(%GBrain.Harnesses.Entitlement{plan_id: id}) when is_binary(id) and id != "" do
    case GBrain.Plans.get(id) do
      %{name: name} -> name
      _ -> id
    end
  end

  defp plan_label(_), do: "—"

  # "Paid" = a platform plan with a non-zero monthly price.
  # BYOK / comp / nil-plan are not paid, even though they may
  # have a stripe subscription (BYOK comp grants don't).
  defp is_paid_plan?(%GBrain.Harnesses.Entitlement{plan_id: id})
       when is_binary(id) and id != "" do
    case GBrain.Plans.get(id) do
      %{stripe: %{price_cents: cents}} when is_integer(cents) and cents > 0 -> true
      _ -> false
    end
  end

  defp is_paid_plan?(_), do: false

  attr :anthropic, :any, required: true
  attr :openai, :any, required: true

  # Stacked rows, one per provider:
  #   "platform"            → :platform key (env-bytes)
  #   "customer · …AAAA"    → customer key (key_hint suffix)
  #   "—"                   → no attachment (BYOK without a key, or
  #                            a backfill miss; proxy 402s)
  defp inference_cell(assigns) do
    ~H"""
    <td class="py-2 text-sm leading-tight">
      <div class="text-base-content/80">
        <span class="text-base-content/50">ant</span>
        {anthropic_label(@anthropic)}
      </div>
      <div class="text-base-content/80">
        <span class="text-base-content/50">oai</span>
        {openai_label(@openai)}
      </div>
    </td>
    """
  end

  defp anthropic_label(nil), do: "—"

  defp anthropic_label(%{anthropic_key: %AnthropicKey{} = key}) do
    case AnthropicKey.type(key) do
      :platform -> "platform"
      :customer -> "customer · " <> (key.key_hint || "")
    end
  end

  defp openai_label(nil), do: "—"

  defp openai_label(%{openai_key: %OpenAIKey{} = key}) do
    case OpenAIKey.type(key) do
      :platform -> "platform"
      :customer -> "customer · " <> (key.key_hint || "")
    end
  end

  defp burn_for(map, harness_id, key) do
    case Map.get(map, harness_id) do
      nil -> 0
      row -> Map.get(row, key, 0)
    end
  end

  defp calls_for(map, harness_id) do
    case Map.get(map, harness_id) do
      nil -> "—"
      row -> Integer.to_string(row.calls)
    end
  end

  defp cents_to_dollars(cents) when is_integer(cents) do
    :erlang.float_to_binary(cents / 100, decimals: 2)
  end
end
