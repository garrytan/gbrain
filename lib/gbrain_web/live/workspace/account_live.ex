defmodule GBrainWeb.Workspace.AccountLive do
  @moduledoc """
  The user's own page at `/workspace/account` — name, the workspaces
  they belong to, the Google accounts that sign them in, and a sign-
  out link.

  Read it as "you" rather than "account": this is where someone
  changes their display name, sees which orgs they're a member of
  (with role), and manages how they get signed in. Org-level settings
  live on `/workspace/orgs/:id/settings`; this page is per-user.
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
        {:ok, assign_state(socket, user)}
    end
  end

  defp assign_state(socket, user) do
    socket
    |> assign(:user, user)
    |> assign(:name, user.name || "")
    |> assign(:errors, %{})
    |> assign(:identities, Accounts.list_oauth_identities(user.id, :google))
    |> assign(:memberships, Orgs.list_for_user(user))
    |> assign(:current_user_is_admin?, admin_for_current_org?(socket, user))
  end

  defp admin_for_current_org?(socket, user) do
    case socket.assigns[:current_org] do
      nil -> false
      org -> Orgs.admin?(org, user)
    end
  end

  @impl true
  def handle_event("validate-profile", %{"profile" => params}, socket) do
    {:noreply, socket |> assign(:name, params["name"] || "") |> assign(:errors, %{})}
  end

  @impl true
  def handle_event("save-profile", %{"profile" => params}, socket) do
    case Accounts.update_profile(socket.assigns.user, %{
           "name" => params["name"] |> to_string() |> String.trim()
         }) do
      {:ok, updated} ->
        {:noreply,
         socket
         |> assign(:user, updated)
         |> assign(:name, updated.name || "")
         |> put_flash(:info, "Saved.")}

      {:error, %Ecto.Changeset{} = cs} ->
        errors = Map.new(cs.errors, fn {field, {msg, _}} -> {field, msg} end)
        {:noreply, assign(socket, :errors, errors)}
    end
  end

  defp role_label(:admin), do: "Admin"
  defp role_label(:member), do: "Member"
  defp role_label(other), do: other |> to_string() |> String.capitalize()

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh flex flex-col">
      <Layout.header
        current_user={@current_user}
        current_org={@current_org}
        current_user_is_admin?={@current_user_is_admin?}
      />

      <main class="flex-1 max-w-5xl mx-auto w-full px-6 pt-12 pb-16">
        <GBrainWeb.Layouts.flash_group flash={@flash} />

        <p class="text-xs tracking-[0.2em] uppercase opacity-60">Profile</p>
        <p class="mt-3 text-base-content/65 max-w-prose">
          Edit your name, see the workspaces you belong to, and manage
          how you sign in.
        </p>

        <%!-- Profile — the name input itself is the page hero. -------- --%>
        <.form
          for={%{}}
          as={:profile}
          phx-change="validate-profile"
          phx-submit="save-profile"
          class="mt-8"
        >
          <label
            for="profile_name"
            class="block text-xs tracking-[0.2em] uppercase opacity-60"
          >
            Name
          </label>
          <input
            type="text"
            id="profile_name"
            name="profile[name]"
            value={@name}
            maxlength="80"
            autocomplete="name"
            placeholder={@user.email}
            class="mt-2 block w-full display text-4xl tracking-tight bg-transparent border-0 border-b border-base-content/10 focus:border-base-content/60 focus:outline-none focus:ring-0 px-0 py-2"
          />
          <p :if={@errors[:name]} class="mt-2 text-sm text-error">
            {@errors[:name]}
          </p>
          <p class="mt-2 text-sm text-base-content/65">
            Shown to other members of the workspaces you belong to.
          </p>

          <div class="mt-4 flex justify-end">
            <button
              type="submit"
              class="inline-flex items-center justify-center min-h-[44px] px-5 rounded bg-base-content text-base-100 hover:bg-base-content/90 text-sm font-medium tracking-tight transition-colors"
            >
              Save
            </button>
          </div>
        </.form>

        <%!-- Workspaces ---------------------------------------------- --%>
        <section class="mt-16 pt-8 border-t border-base-content/10">
          <h2 class="display text-lg">Workspaces</h2>
          <p :if={@memberships == []} class="mt-3 text-base-content/65">
            You're not a member of any workspaces yet.
          </p>

          <ul
            :if={@memberships != []}
            class="mt-4 divide-y divide-base-content/5 border-y border-base-content/5"
          >
            <li :for={m <- @memberships} class="flex items-center gap-4 py-4">
              <div class="flex-1 min-w-0">
                <.link
                  navigate={~p"/workspace/orgs/#{m.org.id}"}
                  class="display truncate hover:underline underline-offset-4 decoration-base-content/30"
                >
                  {m.org.name}
                </.link>
                <p class="text-sm text-base-content/55">{role_label(m.role)}</p>
              </div>
              <.link
                navigate={~p"/workspace/orgs/#{m.org.id}"}
                class="text-sm text-base-content/55 hover:text-base-content"
              >
                Open →
              </.link>
            </li>
          </ul>
        </section>

        <%!-- Connected Google accounts ------------------------------- --%>
        <section class="mt-16 pt-8 border-t border-base-content/10">
          <div class="flex items-baseline justify-between gap-4">
            <h2 class="display text-lg">Sign-in identities</h2>
            <.link
              href={~p"/auth/google?link=true"}
              class="text-sm text-base-content/70 hover:text-base-content underline underline-offset-4 decoration-base-content/30 hover:decoration-base-content/70"
            >
              + Add Google account
            </.link>
          </div>
          <p class="mt-2 text-sm text-base-content/65 max-w-prose">
            Add more Google accounts so any of them can sign you in.
          </p>

          <ul class="mt-4 divide-y divide-base-content/5 border-y border-base-content/5">
            <li :for={identity <- @identities} class="flex items-center justify-between gap-4 py-4">
              <div class="min-w-0">
                <p class="display truncate">{identity.email}</p>
                <p class="text-sm text-base-content/55">
                  Connected {time_ago(identity.inserted_at)}
                </p>
              </div>
              <%= if length(@identities) <= 1 do %>
                <span
                  role="button"
                  aria-disabled="true"
                  class="text-sm text-base-content/30 cursor-not-allowed shrink-0"
                  title="Your last sign-in identity can't be disconnected"
                >
                  Disconnect
                </span>
              <% else %>
                <.link
                  navigate={~p"/workspace/account/identities/#{identity.id}/confirmation"}
                  class="text-sm text-base-content/55 hover:text-error transition-colors shrink-0"
                >
                  Disconnect
                </.link>
              <% end %>
            </li>
          </ul>

          <p :if={length(@identities) <= 1} class="mt-3 text-sm text-base-content/55">
            Your last identity can't be disconnected — you'd lose sign-in. Add another first.
          </p>
        </section>

        <%!-- Session ------------------------------------------------- --%>
        <section class="mt-16 pt-8 border-t border-base-content/10">
          <h2 class="display text-lg">Session</h2>
          <p class="mt-3 text-base-content/70">
            Signed in as <span class="font-medium">{@user.email}</span>.
          </p>
          <.link
            href={~p"/session"}
            method="delete"
            class="mt-4 inline-block text-sm text-base-content/70 hover:text-error transition-colors"
          >
            Sign out
          </.link>
        </section>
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
