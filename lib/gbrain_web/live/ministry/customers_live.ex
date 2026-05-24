defmodule GBrainWeb.Ministry.CustomersLive do
  @moduledoc """
  `/ministry/customers` — every paid signup, newest first.

  One row per paid entitlement (so a single user buying two brains
  shows up twice). Same shape as the inline 5-row preview on
  `/ministry`. Read-only — drill into the brain via its activity
  page, drill into billing via the workspace-level billing page.
  """

  use GBrainWeb, :live_view

  alias GBrain.Harnesses

  import GBrainWeb.MinistryChrome, only: [chrome: 1]
  import GBrainWeb.MinistryComponents, only: [section_header: 1]

  @impl true
  def mount(_params, _session, socket) do
    rows = Harnesses.recent_paid_signups(:all)

    {:ok,
     socket
     |> assign(:page_title, "admin · customers")
     |> assign(:rows, rows)
     |> assign(:total, length(rows))}
  end

  @impl true
  def render(assigns) do
    ~H"""
    <.chrome
      section={:overview}
      page_title="customers"
      page_subtitle="every paid signup, newest first"
    >
      <section class="px-4 sm:px-8 pt-8 sm:pt-10 pb-12">
        <.section_header
          title="paying customers"
          hint={"#{@total} signup#{if @total == 1, do: "", else: "s"}"}
          size={:lg}
        />

        <%= if @rows == [] do %>
          <p class="mt-6 text-sm text-base-content/50 italic">no paid signups yet</p>
        <% else %>
          <ul class="mt-6 divide-y divide-base-content/10 border-y border-base-content/10">
            <li
              :for={row <- @rows}
              class="py-4 grid grid-cols-1 sm:grid-cols-[1fr_auto] gap-2 sm:gap-6 items-baseline"
            >
              <div class="min-w-0">
                <p class="text-base text-base-content/90">
                  {payor_display(row.payor)}
                  <span class="text-base-content/45">·</span>
                  <span class="text-base-content/65">{row.org.name}</span>
                </p>
                <p class="mt-0.5 text-sm text-base-content/55 truncate">
                  {payor_email(row.payor)} · brain "{row.harness.name}" · plan
                  <code class="font-mono text-xs">{row.plan_id}</code>
                </p>
              </div>
              <div class="flex items-baseline gap-6 whitespace-nowrap text-sm">
                <span class="text-base-content/55 tabular-nums">
                  {format_purchase_time(row.purchased_at)}
                </span>
                <.link
                  navigate={~p"/ministry/harnesses/#{row.harness.id}/activity"}
                  class="text-base-content/70 hover:text-base-content underline underline-offset-4 decoration-base-content/25 hover:decoration-base-content/60 transition-colors"
                >
                  activity →
                </.link>
              </div>
            </li>
          </ul>
        <% end %>
      </section>
    </.chrome>
    """
  end

  defp payor_display(%{name: name}) when is_binary(name) and name != "", do: name
  defp payor_display(%{email: email}) when is_binary(email), do: email
  defp payor_display(_), do: "—"

  defp payor_email(%{email: email}) when is_binary(email), do: email
  defp payor_email(_), do: ""

  defp format_purchase_time(%DateTime{} = dt) do
    Calendar.strftime(dt, "%b %-d, %Y · %H:%M UTC")
  end

  defp format_purchase_time(_), do: ""
end
