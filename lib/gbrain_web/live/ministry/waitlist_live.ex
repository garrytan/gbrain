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
  import GBrainWeb.MinistryComponents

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
      <.page_body class="space-y-12">
        <section aria-labelledby="pending-heading">
          <.section_header id="pending-heading" title="pending" />

          <.empty :if={@pending == []} msg="No pending entries." />

          <.data_table :if={@pending != []}>
            <:head>
              <th class="text-left font-normal py-2">email</th>
              <th class="text-left font-normal py-2">name</th>
              <th class="text-left font-normal py-2">joined</th>
              <th class="text-left font-normal py-2">source</th>
              <th class="text-right font-normal py-2"></th>
            </:head>
            <:body>
              <tr :for={entry <- @pending} class="hover:bg-base-content/5">
                <td class="py-2">{entry.user.email}</td>
                <td class="py-2 text-base-content/70">{entry.user.name || "—"}</td>
                <td class="py-2 text-base-content/70 tabular-nums">
                  {Calendar.strftime(entry.inserted_at, "%Y-%m-%d %H:%M")}
                </td>
                <td class="py-2 text-base-content/70">{entry.source}</td>
                <td class="py-2 text-right">
                  <button
                    phx-click="approve"
                    phx-value-id={entry.id}
                    class="inline-flex items-center justify-center min-h-[44px] px-4 rounded bg-base-content text-base-100 hover:bg-base-content/90 text-sm font-medium tracking-tight transition-colors"
                  >
                    Approve
                  </button>
                </td>
              </tr>
            </:body>
          </.data_table>
        </section>

        <section aria-labelledby="approved-heading">
          <.section_header id="approved-heading" title="approved" />

          <.empty :if={@approved == []} msg="No approved entries yet." />

          <.data_table :if={@approved != []}>
            <:head>
              <th class="text-left font-normal py-2">email</th>
              <th class="text-left font-normal py-2">name</th>
              <th class="text-left font-normal py-2">approved</th>
              <th class="text-left font-normal py-2">by</th>
            </:head>
            <:body>
              <tr :for={entry <- @approved} class="hover:bg-base-content/5">
                <td class="py-2">{entry.user.email}</td>
                <td class="py-2 text-base-content/70">{entry.user.name || "—"}</td>
                <td class="py-2 text-base-content/70 tabular-nums">
                  {Calendar.strftime(entry.approved_at, "%Y-%m-%d %H:%M")}
                </td>
                <td class="py-2 text-base-content/70">
                  {(entry.approved_by && entry.approved_by.email) || "—"}
                </td>
              </tr>
            </:body>
          </.data_table>
        </section>
      </.page_body>
    </.chrome>
    """
  end
end
