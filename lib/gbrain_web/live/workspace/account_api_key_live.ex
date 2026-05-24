defmodule GBrainWeb.Workspace.AccountApiKeyLive do
  @moduledoc """
  The user's own page at `/workspace/account/api-key` — manage the
  BYOK provider key (Anthropic or OpenAI) that the user's brains
  use for inference.

  Lives as its own resource (instead of crammed onto
  `/workspace/account`) because the form is non-trivial — provider
  pick, the key itself, validation against the upstream API, and
  the upstream-error banner when the provider rejects our token
  mid-conversation. Keeping it isolated also means the account page
  stays scannable.

  Surfaced from `AccountLive` and from the in-product nudge when a
  BYOK harness lacks a key (`HarnessSetupKeyLive`).
  """

  use GBrainWeb, :live_view

  alias GBrain.Customers
  alias GBrain.Inference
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
    customer = Customers.get_for_user(user)

    {active_provider, active_key} =
      case user |> Inference.Keys.list_active_for_user() |> List.first() do
        {provider, key} -> {provider, key}
        nil -> {nil, nil}
      end

    socket
    |> assign(:user, user)
    |> assign(:has_billing?, customer != nil)
    |> assign(:active_key, active_key)
    |> assign(:active_provider, active_provider)
    |> assign(:inference_provider, active_provider && to_string(active_provider))
    |> assign(:inference_key_hint, active_key && active_key.key_hint)
    |> assign(
      :inference_form_provider,
      (active_provider && to_string(active_provider)) || "anthropic"
    )
    |> assign(:inference_form_error, nil)
    |> assign(:current_user_is_admin?, current_org_admin?(socket, user))
  end

  defp current_org_admin?(socket, user) do
    case socket.assigns[:current_org] do
      nil -> false
      org -> GBrain.Orgs.admin?(org, user)
    end
  end

  # ── customer key save / clear ──────────────────────────────────────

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

  defp soft_delete_for_provider(:anthropic, key),
    do: GBrain.Inference.Anthropic.Keys.soft_delete(key)

  defp soft_delete_for_provider(:openai, key),
    do: GBrain.Inference.OpenAI.Keys.soft_delete(key)

  defp provider_label("anthropic"), do: "Anthropic"
  defp provider_label("openai"), do: "OpenAI"
  defp provider_label(other) when is_binary(other), do: String.capitalize(other)
  defp provider_label(_), do: ""

  defp provider_console_url("anthropic"), do: "https://console.anthropic.com/settings/billing"
  defp provider_console_url("openai"), do: "https://platform.openai.com/account/billing"
  defp provider_console_url(_), do: "#"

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
          API key
        </h1>

        <p class="mt-4 text-base text-base-content/65 max-w-prose leading-relaxed">
          Paste your own Anthropic or OpenAI API key here and every brain in
          your workspace will use it for every chat. You pay your provider
          directly for usage — we don't bill you for it. Validated against
          the provider, stored encrypted. Replace or remove any time.
        </p>

        <div :if={@inference_provider} class="mt-10">
          <div class="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-6 border-b border-base-content/10">
            <div class="min-w-0">
              <p class="text-xs tracking-[0.2em] uppercase opacity-60">
                {provider_label(@inference_provider)}
              </p>
              <p class="mt-2 display text-2xl tracking-tight">
                {@inference_key_hint}
              </p>
              <p class="mt-1 text-sm text-base-content/55">
                Active. Every brain in your workspace uses this key for chat.
              </p>
            </div>
            <button
              type="button"
              phx-click="clear-inference-key"
              class="text-sm text-base-content/65 hover:text-error transition-colors self-start sm:self-end"
            >
              Remove
            </button>
          </div>

          <%!--
            Upstream-error banner. Stamped by the inference proxy when
            the provider returned a 4xx (typically "your credit
            balance is too low"). Cleared on the next successful call,
            so a customer who's already topped up doesn't see a stale
            warning.
          --%>
          <div
            :if={@active_key && @active_key.last_upstream_error_at}
            class="mt-6 border-l-2 border-warning pl-4"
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
          class={["space-y-6", if(@inference_provider, do: "mt-10", else: "mt-8")]}
        >
          <p
            :if={@inference_provider}
            class="text-xs tracking-[0.2em] uppercase opacity-60"
          >
            Replace
          </p>

          <div class="grid grid-cols-1 sm:grid-cols-[12rem_1fr] gap-4 sm:gap-6">
            <div>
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

            <div>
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
      </main>
    </div>
    """
  end
end
