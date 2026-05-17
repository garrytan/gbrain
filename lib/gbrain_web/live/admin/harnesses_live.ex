defmodule GBrainWeb.Admin.HarnessesLive do
  @moduledoc """
  Admin index across all orgs — every brain in the system, with
  status pill and a link into the activity tail.

  Cheap query (one row per brain). Refresh via page reload; we don't
  bother with live updates here because operator-facing dashboards
  benefit from a stable snapshot you can scroll without things
  shifting under you. The per-brain `…/activity` view is where
  things move in real time.
  """

  use GBrainWeb, :live_view

  alias GBrain.Harnesses
  alias GBrain.Harnesses.Harness
  alias GBrain.Repo
  import Ecto.Query
  import GBrainWeb.AdminChrome, only: [chrome: 1]

  @impl true
  def mount(_params, _session, socket) do
    harnesses =
      from(b in Harness,
        order_by: [asc: b.org_id, asc: b.id],
        preload: [machine: :fly_detail]
      )
      |> Repo.all()

    {:ok,
     socket
     |> assign(:page_title, "admin · agents")
     |> assign(:harnesses, harnesses)}
  end

  @impl true
  def render(assigns) do
    ~H"""
    <.chrome
      section={:harnesses}
      page_title="harnesses"
      page_subtitle={"#{length(@harnesses)} across all orgs"}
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
              <th class="text-left font-normal py-2 w-32">status</th>
              <th class="text-left font-normal py-2 w-24"></th>
            </tr>
          </thead>
          <tbody>
            <tr :for={harness <- @harnesses} class="hover:bg-base-content/5">
              <td class="py-2 tabular-nums text-base-content/70">{harness.id}</td>
              <td class="py-2">{harness.name}</td>
              <td class="py-2 tabular-nums text-base-content/70">{harness.org_id}</td>
              <td class="py-2">
                <span class="uppercase tracking-[0.18em] text-sm">
                  {Harnesses.derive_status(harness)}
                </span>
              </td>
              <td class="py-2">
                <.link
                  navigate={~p"/admin/harnesses/#{harness.id}/activity"}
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
end
