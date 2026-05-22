defmodule GBrainWeb.Ministry.PromoInvitesLive do
  @moduledoc """
  Index page for /ministry/gratis — every promo link the operator has
  ever minted, newest first, with redemption status. The "New" CTA in
  the top-right opens `/ministry/gratis/new` for bulk minting.

  Click a row to drill into `/ministry/gratis/:id`.
  """

  use GBrainWeb, :live_view

  alias GBrain.Promos

  import GBrainWeb.MinistryChrome, only: [chrome: 1]
  import GBrainWeb.MinistryComponents

  @impl true
  def mount(_params, _session, socket) do
    {:ok,
     socket
     |> assign(:page_title, "ministry · invites")
     |> assign(:links, Promos.list_all())}
  end

  @impl true
  def render(assigns) do
    ~H"""
    <.chrome
      section={:gratis}
      page_title="gratis"
      page_subtitle="every promo link minted, newest first"
    >
      <:actions>
        <.link
          navigate={~p"/ministry/gratis/new"}
          class="inline-flex items-center justify-center min-h-[44px] px-4 rounded bg-base-content text-base-100 hover:bg-base-content/90 text-sm font-medium tracking-tight transition-colors"
        >
          + New gratis
        </.link>
      </:actions>

      <.page_body>
        <.empty
          :if={@links == []}
          msg="No invites minted yet."
          link_label="Mint your first batch →"
          link_to={~p"/ministry/gratis/new"}
        />

        <.data_table :if={@links != []} min_width="56rem">
          <:head>
            <th class="text-left font-normal py-2 w-16">id</th>
            <th class="text-left font-normal py-2">label</th>
            <th class="text-left font-normal py-2 w-32">plan</th>
            <th class="text-left font-normal py-2 w-20">trial</th>
            <th class="text-left font-normal py-2 w-44">minted</th>
            <th class="text-left font-normal py-2">status</th>
            <th class="text-left font-normal py-2 w-16"></th>
          </:head>
          <:body>
            <tr :for={link <- @links} class="hover:bg-base-content/5">
              <td class="py-2 tabular-nums text-base-content/70">{link.id}</td>
              <td class="py-2 truncate max-w-md">
                <.link
                  navigate={~p"/ministry/gratis/#{link.id}"}
                  class="hover:underline underline-offset-4 decoration-base-content/30"
                >
                  {link.label || "(no label)"}
                </.link>
              </td>
              <td class="py-2 text-sm text-base-content/70">{link.plan_id}</td>
              <td class="py-2 text-base-content/70 tabular-nums">{link.trial_days}d</td>
              <td class="py-2 text-base-content/70 tabular-nums text-xs">
                {format_at(link.inserted_at)}
              </td>
              <td class="py-2">
                <.redemption_status link={link} />
              </td>
              <td class="py-2">
                <.link
                  navigate={~p"/ministry/gratis/#{link.id}"}
                  class="text-sm text-base-content/70 hover:text-base-content underline underline-offset-4 decoration-base-content/25 hover:decoration-base-content/60 transition-colors"
                >
                  view →
                </.link>
              </td>
            </tr>
          </:body>
        </.data_table>
      </.page_body>
    </.chrome>
    """
  end

  attr :link, :any, required: true

  defp redemption_status(%{link: %{redeemed_at: %DateTime{}}} = assigns) do
    ~H"""
    <span class="text-success text-sm">
      redeemed {format_at(@link.redeemed_at)}
      <span :if={@link.redeemed_by} class="text-base-content/55">
        · {@link.redeemed_by.email}
      </span>
    </span>
    """
  end

  defp redemption_status(assigns) do
    ~H"""
    <span class="text-base-content/55 text-sm">outstanding</span>
    """
  end

  defp format_at(%DateTime{} = dt), do: Calendar.strftime(dt, "%Y-%m-%d %H:%M UTC")
  defp format_at(_), do: "—"
end
