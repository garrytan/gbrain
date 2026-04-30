defmodule GBrainWeb.Workspace.AccountLive do
  @moduledoc """
  Account page. Lists the Google accounts the user has linked to their
  GBrain account, with an "Add another" button and per-row "Disconnect."

  The centerpiece of the multi-Gmail linking feature. A user signs up with
  jamison@overton.xyz, then comes here to link jamison@garryslist.org —
  both Gmails feed one brain.
  """

  use GBrainWeb, :live_view

  alias GBrain.{Accounts, Orgs}
  alias GBrainWeb.Workspace.Layout

  @impl true
  def mount(_params, _session, socket) do
    case socket.assigns[:current_user] do
      nil ->
        {:ok, redirect(socket, to: ~p"/")}

      user ->
        {:ok,
         socket
         |> assign_identities(user)
         |> assign(:current_user_is_admin?, admin_for_current_org?(socket, user))}
    end
  end

  defp assign_identities(socket, user) do
    assign(socket, :identities, Accounts.list_oauth_identities(user.id, :google))
  end

  defp admin_for_current_org?(socket, user) do
    case socket.assigns[:current_org] do
      nil -> false
      org -> Orgs.admin?(org, user)
    end
  end

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh flex flex-col">
      <Layout.header
        current_user={@current_user}
        current_org={@current_org}
        current_user_is_admin?={@current_user_is_admin?}
      />

      <main class="flex-1 px-6 pt-12 pb-16">
        <div class="max-w-3xl mx-auto">
          <h1 class="display text-3xl md:text-4xl tracking-tight">
            Account
          </h1>
          <p class="mt-3 text-base-content/70">
            Your connected sign-in identities. Add more so any of your
            Google accounts can sign you in.
          </p>

          <section class="mt-12">
            <div class="flex items-baseline justify-between">
              <h2 class="text-xs tracking-[0.2em] uppercase opacity-60">
                Connected Google accounts
              </h2>
              <.link
                href={~p"/auth/google?link=true"}
                class="btn btn-ghost btn-sm rounded-full"
              >
                + Add another
              </.link>
            </div>

            <ul class="mt-4 divide-y divide-base-300/60 border-y border-base-300/60">
              <li :for={identity <- @identities} class="flex items-center justify-between py-4">
                <div>
                  <p class="font-medium">{identity.email}</p>
                  <p class="text-xs opacity-60">
                    Connected {time_ago(identity.inserted_at)}
                  </p>
                </div>
                <%!--
                  When this is the user's last identity we keep the button visible but
                  disabled — anchors don't have a `disabled` state, so we render a
                  styled span that announces the constraint via aria-disabled.
                --%>
                <%= if length(@identities) <= 1 do %>
                  <span
                    role="button"
                    aria-disabled="true"
                    class="text-sm opacity-30 cursor-not-allowed"
                  >
                    Disconnect
                  </span>
                <% else %>
                  <.link
                    navigate={~p"/workspace/account/identities/#{identity.id}/confirmation"}
                    class="text-sm opacity-60 hover:opacity-100 hover:text-error"
                  >
                    Disconnect
                  </.link>
                <% end %>
              </li>
            </ul>

            <p :if={length(@identities) <= 1} class="mt-3 text-xs opacity-60">
              Your last account can't be disconnected — you'd lose sign-in. Link another first.
            </p>
          </section>

          <section class="mt-16 pt-8 border-t border-base-content/10">
            <h2 class="text-xs tracking-[0.2em] uppercase opacity-60">Session</h2>
            <p class="mt-3 text-base-content/70">
              Signed in as <span class="font-medium">{@current_user.email}</span>.
            </p>
            <.link
              href={~p"/session"}
              method="delete"
              class="mt-4 inline-block text-sm opacity-70 hover:opacity-100 hover:text-error"
            >
              Sign out
            </.link>
          </section>
        </div>
      </main>
    </div>
    """
  end

  defp time_ago(%DateTime{} = dt) do
    diff = DateTime.diff(DateTime.utc_now(), dt, :second)

    cond do
      diff < 60 -> "just now"
      diff < 3600 -> "#{div(diff, 60)}m ago"
      diff < 86_400 -> "#{div(diff, 3600)}h ago"
      diff < 2_592_000 -> "#{div(diff, 86_400)}d ago"
      true -> Calendar.strftime(dt, "%b %-d, %Y")
    end
  end
end
