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
     |> assign(:page_title, "admin · harnesses")
     |> assign(:harnesses, harnesses)}
  end

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh bg-base-100 text-base-content font-mono">
      <header class="border-b border-base-content/15 px-6 py-4">
        <h1 class="text-lg">admin / brains</h1>
        <p class="text-xs opacity-55 mt-1">{length(@harnesses)} brains across all orgs</p>
      </header>

      <main id="main-content" class="p-6">
        <p :if={@harnesses == []} class="text-sm opacity-55">No brains in the system.</p>

        <table :if={@harnesses != []} class="text-xs w-full border-separate border-spacing-y-1">
          <thead class="text-[10px] uppercase tracking-wider opacity-55">
            <tr>
              <th class="text-left">id</th>
              <th class="text-left">name</th>
              <th class="text-left">org</th>
              <th class="text-left">status</th>
              <th class="text-left"></th>
            </tr>
          </thead>
          <tbody>
            <tr :for={harness <- @harnesses} class="hover:bg-base-content/5">
              <td>{harness.id}</td>
              <td>{harness.name}</td>
              <td>{harness.org_id}</td>
              <td>{Harnesses.derive_status(harness)}</td>
              <td>
                <.link
                  navigate={~p"/admin/harnesses/#{harness.id}/activity"}
                  class="underline opacity-70 hover:opacity-100"
                >
                  activity →
                </.link>
              </td>
            </tr>
          </tbody>
        </table>
      </main>
    </div>
    """
  end
end
