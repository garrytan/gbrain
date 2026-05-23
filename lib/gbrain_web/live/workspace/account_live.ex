defmodule GBrainWeb.Workspace.AccountLive do
  @moduledoc """
  The user's own page at `/workspace/account`. Read-only by design —
  every actionable surface (profile editing, API key, identity
  disconnects) lives at its own URL and is reached via a card under
  the Settings section.

  Layout, in scan order:

    * **Who you are** — display-sized "Hello, _name_" greeting,
      with "Signed in as _email_" beneath. The name is a link to
      `/workspace/account/profile` — clicking your name opens the
      profile editor (name + sign-in identities).
    * **Account switcher** — other accounts signed in on this
      browser, as card-shaped switch actions. Section is omitted
      when only one account is signed in. Followed by a
      "+ Sign in to another account" OAuth link.
    * **Sign out** — sign out of this browser or everywhere.

  Workspaces are intentionally absent — the workspace switcher in
  the global nav covers that surface. Settings (API key,
  per-resource pages) are reached from their in-product entry
  points (the BYOK nudge during harness setup, direct URL
  bookmarks); this page stays minimal so the everyday "who am I /
  switch / sign out" loop reads in one glance.
  """

  use GBrainWeb, :live_view

  alias GBrain.{Accounts, Orgs}
  alias GBrainWeb.Workspace.Layout

  @impl true
  def mount(_params, session, socket) do
    case socket.assigns[:current_user] do
      nil ->
        {:ok, redirect(socket, to: ~p"/")}

      user ->
        {:ok, assign_state(socket, user, session)}
    end
  end

  defp assign_state(socket, user, session) do
    {device_sessions, active_session_id} = load_device_sessions(session)

    socket
    |> assign(:user, user)
    |> assign(:current_user_is_admin?, admin_for_current_org?(socket, user))
    |> assign(:device_sessions, device_sessions)
    |> assign(:active_session_id, active_session_id)
  end

  defp load_device_sessions(session) when is_map(session) do
    ids = session["sessions"] || session[:sessions] || []
    active = session["session"] || session[:session]
    {Accounts.list_sessions_with_users(ids), active}
  end

  defp load_device_sessions(_), do: {[], nil}

  defp admin_for_current_org?(socket, user) do
    case socket.assigns[:current_org] do
      nil -> false
      org -> Orgs.admin?(org, user)
    end
  end

  defp display_name(%{name: name}) when is_binary(name) and name != "", do: name
  defp display_name(%{email: email}), do: email

  # Non-active device sessions only.
  defp other_device_sessions(device_sessions, active_session_id) do
    Enum.reject(device_sessions, fn {s, _u} -> s.id == active_session_id end)
  end

  @impl true
  def render(assigns) do
    assigns =
      assign(
        assigns,
        :others,
        other_device_sessions(assigns.device_sessions, assigns.active_session_id)
      )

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

        <%!-- Who you are — "Hello, [name]" + signed-in-as line. The
              name is a link to /workspace/account/profile so clicking
              your own name opens the profile editor. ---------------- --%>
        <section>
          <h1 class="display text-4xl md:text-5xl tracking-tight leading-[1.05]">
            Hello, <.link
              navigate={~p"/workspace/account/profile"}
              class="underline underline-offset-[6px] decoration-base-content/20 hover:decoration-base-content/60 transition-colors"
            >
              {display_name(@user)}
            </.link>.
          </h1>
          <p class="mt-3 text-base text-base-content/65">
            Signed in as <span class="font-medium">{@user.email}</span>.
          </p>
        </section>

        <%!-- Account switcher (other device sessions) -------------- --%>
        <section
          :if={@others != []}
          aria-labelledby="account-switcher-heading"
          class="mt-16 pt-8 border-t border-base-content/10"
        >
          <h2
            id="account-switcher-heading"
            class="display text-2xl tracking-tight"
          >
            Account switcher
          </h2>
          <p class="mt-2 text-sm text-base-content/55 max-w-prose">
            Other accounts this browser is signed in as. Tap one to
            switch — no re-auth.
          </p>

          <ul class="mt-4 grid grid-cols-1 sm:grid-cols-2 gap-4">
            <li :for={{sess, sess_user} <- @others}>
              <.form
                for={%{}}
                action={~p"/workspace/account/switch"}
                method="post"
                class="contents"
              >
                <input type="hidden" name="session_id" value={sess.id} />
                <input
                  type="hidden"
                  name="next"
                  value={~p"/workspace/account"}
                />
                <button
                  type="submit"
                  class="group block w-full text-left p-6 rounded-2xl border border-base-content/10 hover:border-base-content/30 hover:bg-base-200/40 transition-all min-h-[44px]"
                  aria-label={"Switch to #{sess_user.name || sess_user.email}"}
                >
                  <p class="display text-xl tracking-tight truncate group-hover:text-primary transition-colors">
                    {sess_user.name || sess_user.email}
                  </p>
                  <p class="text-sm text-base-content/55 truncate mt-1">
                    {sess_user.email}
                  </p>
                </button>
              </.form>
            </li>
          </ul>
        </section>

        <%!-- Sign in (add another account to this device) ------------- --%>
        <section class={if @others == [], do: "mt-16", else: "mt-10"}>
          <.link
            href={~p"/auth/google"}
            class="inline-flex items-center min-h-[44px] text-base hover:text-primary underline underline-offset-4 decoration-base-content/30 hover:decoration-primary/60 transition-colors"
          >
            + Sign in to another account
          </.link>
          <p class="mt-2 text-sm text-base-content/55 max-w-prose">
            Adds a Google account to this browser without signing the
            current one out.
          </p>
        </section>

        <%!-- Sign out ---------------------------------------------- --%>
        <section
          aria-labelledby="sign-out-heading"
          class="mt-16 pt-8 border-t border-base-content/10"
        >
          <h2 id="sign-out-heading" class="display text-2xl tracking-tight">
            Sign out
          </h2>
          <div class="mt-4 flex flex-col sm:flex-row gap-4 sm:items-center">
            <.link
              href={~p"/session"}
              method="delete"
              class="text-sm text-base-content/70 hover:text-error transition-colors min-h-[44px] inline-flex items-center"
            >
              Sign out of this browser
            </.link>
            <.link
              navigate={~p"/workspace/account/sessions/sign-out-everywhere/confirmation"}
              class="text-sm text-base-content/70 hover:text-error transition-colors min-h-[44px] inline-flex items-center"
            >
              Sign out everywhere
            </.link>
          </div>
        </section>
      </main>
    </div>
    """
  end
end
