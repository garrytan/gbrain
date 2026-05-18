defmodule GBrainWeb.Ministry.WaitlistLive do
  @moduledoc """
  Admin index of waitlist entries. Pending users at the top with an
  Approve button per row; approved + declined sections below for
  reference.

  This is the ONLY place approvals happen. The OAuth callback creates
  `:pending` entries on first sign-in (including for admins); admins
  approve themselves through this UI on first deploy under the
  waitlist gate, then approve other people the same way as they sign
  up. One code path, no console step, no special-casing in auth.
  """

  use GBrainWeb, :live_view

  alias GBrain.{Repo, Waitlist}
  alias GBrain.Waitlist.Entry

  import GBrainWeb.MinistryChrome, only: [chrome: 1]

  @impl true
  def mount(_params, _session, socket) do
    {:ok,
     socket
     |> assign(:page_title, "admin · waitlist")
     |> load_entries()}
  end

  @impl true
  def handle_event("approve", %{"id" => id}, socket) do
    entry = Repo.get!(Entry, id) |> Repo.preload(:user)

    case Waitlist.approve(entry, by: socket.assigns.current_user) do
      {:ok, _approved} ->
        {:noreply,
         socket
         |> put_flash(:info, "Approved #{entry.user.email}.")
         |> load_entries()}

      {:error, _changeset} ->
        {:noreply, put_flash(socket, :error, "Could not approve — try again.")}
    end
  end

  defp load_entries(socket) do
    pending = Waitlist.list_by_status(:pending) |> Repo.preload(:user)
    approved = Waitlist.list_by_status(:approved) |> Repo.preload([:user, :approved_by])

    socket
    |> assign(:pending, pending)
    |> assign(:approved, approved)
  end

  @impl true
  def render(assigns) do
    ~H"""
    <.chrome
      section={:waitlist}
      page_title="waitlist"
      page_subtitle={"#{length(@pending)} pending, #{length(@approved)} approved"}
    >
      <div class="px-8 py-8 space-y-12">
        <section>
          <h2 class="text-xs uppercase tracking-wider opacity-55 mb-3">Pending</h2>

          <p :if={@pending == []} class="text-sm opacity-55">
            No pending entries.
          </p>

          <table
            :if={@pending != []}
            class="text-xs w-full border-separate border-spacing-y-1"
          >
            <thead class="text-[10px] uppercase tracking-wider opacity-55">
              <tr>
                <th class="text-left">email</th>
                <th class="text-left">name</th>
                <th class="text-left">joined</th>
                <th class="text-left">source</th>
                <th class="text-right"></th>
              </tr>
            </thead>
            <tbody>
              <tr :for={entry <- @pending} class="hover:bg-base-content/5">
                <td>{entry.user.email}</td>
                <td>{entry.user.name || "—"}</td>
                <td>{Calendar.strftime(entry.inserted_at, "%Y-%m-%d %H:%M")}</td>
                <td>{entry.source}</td>
                <td class="text-right">
                  <button
                    phx-click="approve"
                    phx-value-id={entry.id}
                    class="btn btn-xs btn-primary rounded-full"
                  >
                    Approve
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </section>

        <section>
          <h2 class="text-xs uppercase tracking-wider opacity-55 mb-3">Approved</h2>

          <p :if={@approved == []} class="text-sm opacity-55">
            No approved entries yet.
          </p>

          <table
            :if={@approved != []}
            class="text-xs w-full border-separate border-spacing-y-1"
          >
            <thead class="text-[10px] uppercase tracking-wider opacity-55">
              <tr>
                <th class="text-left">email</th>
                <th class="text-left">name</th>
                <th class="text-left">approved</th>
                <th class="text-left">by</th>
              </tr>
            </thead>
            <tbody>
              <tr :for={entry <- @approved} class="hover:bg-base-content/5">
                <td>{entry.user.email}</td>
                <td>{entry.user.name || "—"}</td>
                <td>{Calendar.strftime(entry.approved_at, "%Y-%m-%d %H:%M")}</td>
                <td>{(entry.approved_by && entry.approved_by.email) || "—"}</td>
              </tr>
            </tbody>
          </table>
        </section>
      </div>
    </.chrome>
    """
  end
end
