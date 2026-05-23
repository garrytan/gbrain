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

  alias GBrain.{Accounts, Customers, Orgs}
  alias GBrain.Inference
  alias GBrainWeb.Workspace.Layout
  import GBrainWeb.Workspace.UI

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
    customer = Customers.get_for_user(user)
    {device_sessions, active_session_id} = load_device_sessions(session)

    {active_provider, active_key} =
      case user |> Inference.Keys.list_active_for_user() |> List.first() do
        {provider, key} -> {provider, key}
        nil -> {nil, nil}
      end

    socket
    |> assign(:user, user)
    |> assign(:name, user.name || "")
    |> assign(:errors, %{})
    |> assign(:identities, Accounts.list_oauth_identities(user.id, :google))
    |> assign(:memberships, Orgs.list_for_user(user))
    |> assign(:has_billing?, customer != nil)
    |> assign(:customer, customer)
    |> assign(:active_key, active_key)
    |> assign(:active_provider, active_provider)
    |> assign(:inference_provider, active_provider && to_string(active_provider))
    |> assign(:inference_key_hint, active_key && active_key.key_hint)
    |> assign(
      :inference_form_provider,
      (active_provider && to_string(active_provider)) || "anthropic"
    )
    |> assign(:inference_form_error, nil)
    |> assign(:current_user_is_admin?, admin_for_current_org?(socket, user))
    |> assign(:device_sessions, device_sessions)
    |> assign(:active_session_id, active_session_id)
  end

  # The cookie carries the device's :sessions list + :session active id.
  # Hydrate them into {session, user} pairs so the switcher can render
  # the other accounts signed in on this browser.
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

  # ── customer key save / clear ──────────────────────────────────────────

  @impl true
  def handle_event("save-inference-key", %{"inference" => params}, socket) do
    provider = params["provider"] || "anthropic"
    raw_key = params["key"] |> to_string() |> String.trim()

    cond do
      raw_key == "" ->
        {:noreply, assign(socket, :inference_form_error, "Paste a key to save.")}

      true ->
        case Inference.Keys.set_customer_key(socket.assigns.user, provider, raw_key) do
          {:ok, key} ->
            {:noreply,
             socket
             |> assign(:active_key, key)
             |> assign(:active_provider, String.to_existing_atom(provider))
             |> assign(:inference_provider, provider)
             |> assign(:inference_key_hint, key.key_hint)
             |> assign(:inference_form_provider, provider)
             |> assign(:inference_form_error, nil)
             |> put_flash(:info, "API key saved.")}

          {:error, :invalid_key} ->
            {:noreply,
             assign(
               socket,
               :inference_form_error,
               "The provider rejected that key. Check the key and try again."
             )}

          {:error, {:unknown_provider, _}} ->
            {:noreply, assign(socket, :inference_form_error, "Unknown provider.")}

          {:error, :empty_key} ->
            {:noreply, assign(socket, :inference_form_error, "Paste a key to save.")}

          {:error, {:network, _}} ->
            {:noreply,
             assign(
               socket,
               :inference_form_error,
               "Couldn't reach the provider to validate the key. Try again in a moment."
             )}

          {:error, {:provider_http, status}} ->
            {:noreply,
             assign(
               socket,
               :inference_form_error,
               "Provider returned HTTP #{status} when validating. Check the key and try again."
             )}

          {:error, _other} ->
            {:noreply,
             assign(
               socket,
               :inference_form_error,
               "Couldn't save the key. Try again in a moment."
             )}
        end
    end
  end

  @impl true
  def handle_event("clear-inference-key", _params, socket) do
    case {socket.assigns.active_key, socket.assigns.active_provider} do
      {nil, _} ->
        {:noreply, socket}

      {key, provider} ->
        {:ok, _} = soft_delete_for_provider(provider, key)

        {:noreply,
         socket
         |> assign(:active_key, nil)
         |> assign(:active_provider, nil)
         |> assign(:inference_provider, nil)
         |> assign(:inference_key_hint, nil)
         |> assign(:inference_form_provider, "anthropic")
         |> assign(:inference_form_error, nil)
         |> put_flash(:info, "API key removed.")}
    end
  end

  defp provider_label("anthropic"), do: "Anthropic"
  defp provider_label("openai"), do: "OpenAI"
  defp provider_label(other) when is_binary(other), do: String.capitalize(other)
  defp provider_label(_), do: ""

  defp provider_console_url("anthropic"), do: "https://console.anthropic.com/settings/billing"
  defp provider_console_url("openai"), do: "https://platform.openai.com/account/billing"
  defp provider_console_url(_), do: "#"

  # "2m ago" / "3h ago" / "5d ago" / "2026-05-19" past a week.
  # Mirrors the helper in HarnessRecordsLive — small enough that
  # inlining beats extracting a shared util. If a third caller
  # appears, promote to GBrainWeb.Workspace.UI.
  defp format_relative_time(nil), do: ""

  defp format_relative_time(%DateTime{} = dt) do
    diff = DateTime.diff(DateTime.utc_now(), dt)

    cond do
      diff < 60 -> "just now"
      diff < 3600 -> "#{div(diff, 60)}m ago"
      diff < 86_400 -> "#{div(diff, 3600)}h ago"
      diff < 7 * 86_400 -> "#{div(diff, 86_400)}d ago"
      true -> Calendar.strftime(dt, "%Y-%m-%d")
    end
  end

  defp soft_delete_for_provider(:anthropic, key),
    do: GBrain.Inference.Anthropic.Keys.soft_delete(key)

  defp soft_delete_for_provider(:openai, key),
    do: GBrain.Inference.OpenAI.Keys.soft_delete(key)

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
        current_membership={@current_membership}
        other_memberships={@other_memberships}
      />

      <main id="main-content" class="flex-1 max-w-5xl mx-auto w-full px-6 pt-12 pb-16">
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
            <.primary_button>Save</.primary_button>
          </div>
        </.form>

        <%!-- Workspaces ---------------------------------------------- --%>
        <section class="mt-16 pt-8 border-t border-base-content/10">
          <h2 class="display text-lg">Workspaces</h2>
          <p :if={@memberships == []} class="mt-3 text-base-content/65">
            You're not a member of any workspaces yet.
          </p>

          <.divided_list :if={@memberships != []}>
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
          </.divided_list>
        </section>

        <%!-- Signed in on this device ------------------------------ --%>
        <section
          :if={length(@device_sessions) > 1}
          class="mt-16 pt-8 border-t border-base-content/10"
        >
          <div class="flex items-baseline justify-between gap-4">
            <h2 class="display text-lg">Signed in on this device</h2>
            <.tertiary_link href={~p"/auth/google"} class="text-sm">
              + Add account
            </.tertiary_link>
          </div>
          <p class="mt-2 text-sm text-base-content/65 max-w-prose">
            Every account this browser is signed in as. Click one to
            switch — no re-auth required.
          </p>

          <.divided_list>
            <li
              :for={{sess, sess_user} <- @device_sessions}
              class="flex items-center justify-between gap-4 py-4"
            >
              <div class="min-w-0">
                <p class="display truncate">{sess_user.name || sess_user.email}</p>
                <p class="text-sm text-base-content/55">
                  {sess_user.email}<span :if={sess.id == @active_session_id}> · Active now</span>
                </p>
              </div>
              <div class="flex items-center gap-4 shrink-0">
                <.form
                  :if={sess.id != @active_session_id}
                  for={%{}}
                  action={~p"/workspace/account/switch"}
                  method="post"
                >
                  <input type="hidden" name="session_id" value={sess.id} />
                  <button
                    type="submit"
                    class="text-sm text-base-content/55 hover:text-base-content transition-colors"
                  >
                    Switch
                  </button>
                </.form>
                <.link
                  href={~p"/workspace/account/sessions/#{sess.id}"}
                  method="delete"
                  class="text-sm text-base-content/55 hover:text-error transition-colors"
                >
                  Sign out
                </.link>
              </div>
            </li>
          </.divided_list>
        </section>

        <%!-- Connected Google accounts ------------------------------- --%>
        <section class="mt-16 pt-8 border-t border-base-content/10">
          <div class="flex items-baseline justify-between gap-4">
            <h2 class="display text-lg">Sign-in identities</h2>
            <.tertiary_link href={~p"/auth/google"} class="text-sm">
              + Sign in with another Google account
            </.tertiary_link>
          </div>
          <p class="mt-2 text-sm text-base-content/65 max-w-prose">
            Google accounts that sign you in to <span class="font-medium">{@user.email}</span>.
            A different Google account creates a separate user on this device — flip between
            them in "Signed in on this device" above.
          </p>

          <.divided_list>
            <li :for={identity <- @identities} class="flex items-center justify-between gap-4 py-4">
              <div class="min-w-0">
                <p class="display truncate">{identity.email}</p>
                <p class="text-sm text-base-content/55">
                  Connected {time_ago(identity.inserted_at)}
                </p>
              </div>
              <.link
                :if={length(@identities) > 1}
                navigate={~p"/workspace/account/identities/#{identity.id}/confirmation"}
                class="text-sm text-base-content/55 hover:text-error transition-colors shrink-0"
              >
                Disconnect
              </.link>
            </li>
          </.divided_list>

          <p :if={length(@identities) <= 1} class="mt-3 text-sm text-base-content/55">
            Your last identity can't be disconnected — you'd lose sign-in. Add another first.
          </p>
        </section>

        <%!-- Billing ------------------------------------------------- --%>
        <section :if={@has_billing?} class="mt-16 pt-8 border-t border-base-content/10">
          <h2 class="display text-lg">Billing</h2>
          <p class="mt-2 text-sm text-base-content/65 max-w-prose">
            Manage your subscription, payment method, and invoices through Stripe. Plan
            changes and cancellations happen there.
          </p>
          <.link
            href={~p"/billing/portal"}
            method="get"
            class="mt-4 inline-flex items-center gap-1 text-sm font-medium hover:text-primary transition-colors"
          >
            Open billing portal →
          </.link>
        </section>

        <%!-- API keys ----------------------------------------- --%>
        <section
          :if={@has_billing?}
          id="api-key"
          class="mt-16 pt-8 border-t border-base-content/10 scroll-mt-24"
        >
          <h2 class="display text-lg">API key</h2>
          <p class="mt-2 text-sm text-base-content/65 max-w-prose">
            Paste your own Anthropic or OpenAI key and your brains will use
            it for every chat instead of ours. We validate the key against
            the provider and store it encrypted. You can replace or remove
            it any time.
          </p>

          <div :if={@inference_provider}>
            <div class="mt-6 flex items-center justify-between gap-4">
              <div class="min-w-0">
                <p class="text-xs tracking-[0.2em] uppercase opacity-60">
                  {provider_label(@inference_provider)}
                </p>
                <p class="mt-2 display text-2xl tracking-tight">
                  {@inference_key_hint}
                </p>
                <p class="mt-1 text-sm text-base-content/55">
                  Active. Used for every chat from your brains.
                </p>
              </div>
              <button
                type="button"
                phx-click="clear-inference-key"
                class="text-sm text-base-content/55 hover:text-error transition-colors shrink-0"
              >
                Remove
              </button>
            </div>

            <%!--
              Upstream-error banner. Stamped by the inference proxy when
              the provider returned a 4xx (typically "your credit
              balance is too low"). Cleared on the next successful call,
              so a customer who's already topped up doesn't see a
              stale warning.
            --%>
            <div
              :if={@active_key && @active_key.last_upstream_error_at}
              class="mt-4 rounded-lg border border-warning/40 bg-warning/5 px-4 py-3"
              role="status"
            >
              <p class="text-xs tracking-[0.2em] uppercase opacity-70">
                {provider_label(@inference_provider)} returned an error · {format_relative_time(
                  @active_key.last_upstream_error_at
                )}
              </p>
              <p class="mt-2 text-sm leading-relaxed">
                {@active_key.last_upstream_error_msg}
              </p>
              <p class="mt-3 text-sm">
                <a
                  href={provider_console_url(@inference_provider)}
                  target="_blank"
                  rel="noopener"
                  class="underline underline-offset-4 decoration-base-content/40 hover:decoration-base-content"
                >
                  Open {provider_label(@inference_provider)} console →
                </a>
              </p>
            </div>
          </div>

          <.form
            for={%{}}
            as={:inference}
            phx-submit="save-inference-key"
            class="mt-8 space-y-4"
          >
            <p
              :if={@inference_provider}
              class="text-xs tracking-[0.2em] uppercase opacity-60"
            >
              Replace
            </p>

            <div class="flex flex-col md:flex-row gap-4 md:items-end">
              <div class="md:w-48">
                <label
                  for="inference_provider"
                  class="block text-xs tracking-[0.2em] uppercase opacity-60"
                >
                  Provider
                </label>
                <select
                  id="inference_provider"
                  name="inference[provider]"
                  class="mt-2 block w-full bg-transparent border-0 border-b border-base-content/10 focus:border-base-content/60 focus:outline-none focus:ring-0 px-0 py-2 text-base"
                >
                  <option value="anthropic" selected={@inference_form_provider == "anthropic"}>
                    Anthropic
                  </option>
                  <option value="openai" selected={@inference_form_provider == "openai"}>
                    OpenAI
                  </option>
                </select>
              </div>

              <div class="flex-1">
                <label
                  for="inference_key"
                  class="block text-xs tracking-[0.2em] uppercase opacity-60"
                >
                  Key
                </label>
                <input
                  id="inference_key"
                  type="password"
                  name="inference[key]"
                  autocomplete="off"
                  spellcheck="false"
                  placeholder="sk-…"
                  class="mt-2 block w-full bg-transparent border-0 border-b border-base-content/10 focus:border-base-content/60 focus:outline-none focus:ring-0 px-0 py-2 text-base font-mono"
                />
              </div>
            </div>

            <p :if={@inference_form_error} class="text-sm text-error">
              {@inference_form_error}
            </p>

            <div class="flex justify-end">
              <.primary_button>Save key</.primary_button>
            </div>
          </.form>
        </section>

        <%!-- Session ------------------------------------------------- --%>
        <section class="mt-16 pt-8 border-t border-base-content/10">
          <h2 class="display text-lg">Session</h2>
          <p class="mt-3 text-base-content/70">
            Signed in as <span class="font-medium">{@user.email}</span>.
          </p>
          <div class="mt-4 flex flex-col sm:flex-row gap-4 sm:items-center">
            <.link
              href={~p"/session"}
              method="delete"
              class="text-sm text-base-content/70 hover:text-error transition-colors"
            >
              Sign out of this browser
            </.link>
            <.link
              navigate={~p"/workspace/account/sessions/sign-out-everywhere/confirmation"}
              class="text-sm text-base-content/70 hover:text-error transition-colors"
            >
              Sign out everywhere
            </.link>
          </div>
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
