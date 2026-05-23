defmodule GBrainWeb.Workspace.AccountProfileLive do
  @moduledoc """
  The user's profile editing page at `/workspace/account/profile`.

  Holds everything tied to the user record:

    * **Name** — the only mutable display field today; falls back to
      email when blank.
    * **Sign-in identities** — Google OAuth identities that resolve
      to this user. List + add + disconnect (gated to >1, behind the
      existing `/identities/:id/confirmation` page).

  Why both live here: they're both "your user record." The previous
  shape had them as two separate Settings cards on /account, which
  read as redundant alongside the existing "Other accounts" section
  (other users on this device, not other identities for this user).
  One page, two related concerns.
  """

  use GBrainWeb, :live_view

  alias GBrain.{Accounts, Orgs}
  alias GBrainWeb.Workspace.Layout
  import GBrainWeb.Workspace.UI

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

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh flex flex-col">
      <Layout.header
        current_user={@current_user}
        current_org={@current_org}
        current_user_is_admin?={@current_user_is_admin?}
        current_membership={@current_membership}
        other_memberships={@other_memberships}
      />

      <main id="main-content" class="flex-1 max-w-3xl mx-auto w-full px-6 pt-12 pb-16">
        <GBrainWeb.Layouts.flash_group flash={@flash} />

        <nav class="text-sm" aria-label="Breadcrumb">
          <.link
            navigate={~p"/workspace/account"}
            class="text-base-content/55 hover:text-base-content underline underline-offset-4 decoration-base-content/25 hover:decoration-base-content/60 transition-colors"
          >
            ← Back to account
          </.link>
        </nav>

        <h1 class="display text-4xl md:text-5xl tracking-tight mt-6 leading-[1.05]">
          Profile
        </h1>

        <p class="mt-4 text-base text-base-content/65 max-w-prose leading-relaxed">
          Your user record on gbrain. Name is what other workspace
          members see; sign-in identities are the Google accounts
          that resolve to you.
        </p>

        <%!-- Name ----------------------------------------------- --%>
        <.form
          for={%{}}
          as={:profile}
          phx-change="validate-profile"
          phx-submit="save-profile"
          class="mt-12 space-y-6"
        >
          <div>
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
              class="mt-2 block w-full display text-3xl md:text-4xl tracking-tight bg-transparent border-0 border-b border-base-content/15 focus:border-base-content/60 focus:outline-none focus:ring-0 px-0 py-2"
            />
            <p :if={@errors[:name]} class="mt-2 text-sm text-error">
              {@errors[:name]}
            </p>
            <p class="mt-3 text-sm text-base-content/55">
              Falls back to your email when blank.
            </p>
          </div>

          <div class="flex justify-end">
            <.primary_button>Save</.primary_button>
          </div>
        </.form>

        <%!-- Sign-in identities ---------------------------------- --%>
        <section
          aria-labelledby="identities-heading"
          class="mt-16 pt-8 border-t border-base-content/10"
        >
          <h2 id="identities-heading" class="display text-2xl tracking-tight">
            Sign-in identities
          </h2>
          <p class="mt-2 text-sm text-base-content/55 max-w-prose">
            Google accounts that sign you in to <span class="font-medium">{@user.email}</span>.
            A different Google account creates a separate user on this device — flip
            between them on the <.link
              navigate={~p"/workspace/account"}
              class="underline underline-offset-4 decoration-base-content/30 hover:decoration-base-content/60"
            >account page</.link>.
          </p>

          <ul class="mt-6 divide-y divide-base-content/10 border-t border-b border-base-content/10">
            <li
              :for={identity <- @identities}
              class="flex items-center justify-between gap-4 py-4"
            >
              <div class="min-w-0">
                <p class="display text-lg tracking-tight truncate">{identity.email}</p>
                <p class="text-sm text-base-content/55">
                  Connected {time_ago(identity.inserted_at)}
                </p>
              </div>
              <.link
                :if={length(@identities) > 1}
                navigate={~p"/workspace/account/identities/#{identity.id}/confirmation"}
                class="text-sm uppercase tracking-[0.18em] text-base-content/65 hover:text-error underline underline-offset-4 decoration-base-content/25 hover:decoration-error/60 transition-colors min-h-[44px] px-2 inline-flex items-center shrink-0"
              >
                Disconnect
              </.link>
            </li>
          </ul>

          <p :if={length(@identities) <= 1} class="mt-3 text-sm text-base-content/55">
            Your last identity can't be disconnected — you'd lose sign-in.
            Add another first.
          </p>

          <div class="mt-6">
            <.link
              href={~p"/auth/google"}
              class="inline-flex items-center min-h-[44px] text-base hover:text-primary underline underline-offset-4 decoration-base-content/30 hover:decoration-primary/60 transition-colors"
            >
              + Add Google account
            </.link>
          </div>
        </section>
      </main>
    </div>
    """
  end
end
