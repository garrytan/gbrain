defmodule GBrainWeb.Workspace.HarnessSetupKeyLive do
  @moduledoc """
  Pre-launch wizard at `/workspace/harnesses/:harness_id/setup-key`.

  Hard gate for BYOK brains with no inference key on file. Mounted
  before `/workspace/harnesses/:id/*` chat routes; if the gate
  predicate fails, those routes redirect here. Once a valid key is
  saved, redirect back to the brain's chat.

  Platform-key brains (Explorer / Researcher / Savant) NEVER hit
  this LiveView. The redirect predicate
  `Harnesses.needs_inference_key_setup?/2` short-circuits on
  `plan.inference.bring_your_own_key == false`.

  Strips the workspace header chrome on purpose. This is a moment,
  not a configuration screen.
  """

  use GBrainWeb, :live_view

  alias GBrain.{Customers, Harnesses}
  import GBrainWeb.Workspace.UI

  @impl true
  def mount(%{"harness_id" => harness_id}, _session, socket) do
    user = socket.assigns[:current_user]
    harness_id = parse_id(harness_id)

    cond do
      is_nil(user) ->
        {:ok,
         socket
         |> put_flash(:error, "Sign in to continue.")
         |> redirect(to: ~p"/")}

      is_nil(harness_id) ->
        {:ok, redirect(socket, to: ~p"/workspace")}

      true ->
        # TODO: wire up: confirm the user is a member of the harness's org
        # before letting them see the brain name. Same authorization shape
        # as OrgDashboardLive — `Orgs.member?(org, user)`.
        case Harnesses.get(harness_id) do
          nil ->
            {:ok, redirect(socket, to: ~p"/workspace")}

          harness ->
            {:ok, assign_state(socket, user, harness)}
        end
    end
  end

  defp assign_state(socket, user, harness) do
    customer = Customers.get_for_user(user)

    socket
    |> assign(:page_title, "Activate your brain")
    |> assign(:user, user)
    |> assign(:harness, harness)
    |> assign(:customer, customer)
    |> assign(:inference_form_provider, "anthropic")
    |> assign(:inference_form_error, nil)
  end

  @impl true
  def handle_event("clear-error", _params, socket) do
    {:noreply, assign(socket, :inference_form_error, nil)}
  end

  @impl true
  def handle_event("save-inference-key", %{"inference" => params}, socket) do
    provider = params["provider"] || "anthropic"
    raw_key = params["key"] |> to_string() |> String.trim()
    customer = ensure_customer!(socket)

    cond do
      is_nil(customer) ->
        {:noreply,
         assign(
           socket,
           :inference_form_error,
           "We need a billing account on file before saving a key. Open billing first."
         )}

      raw_key == "" ->
        {:noreply, assign(socket, :inference_form_error, "Paste a key to continue.")}

      true ->
        case Customers.set_inference_key(customer, provider, raw_key) do
          {:ok, _updated} ->
            {:noreply,
             socket
             |> put_flash(:info, "Key saved. Your brain is awake.")
             |> redirect(to: ~p"/workspace/harnesses/#{socket.assigns.harness.id}/chats")}

          {:error, :invalid_key} ->
            {:noreply,
             assign(
               socket,
               :inference_form_error,
               provider_label(provider) <>
                 " rejected that key. Check it on your provider dashboard and try again."
             )}

          {:error, {:unknown_provider, _}} ->
            {:noreply, assign(socket, :inference_form_error, "Pick a supported provider.")}

          {:error, :empty_key} ->
            {:noreply, assign(socket, :inference_form_error, "Paste a key to continue.")}

          {:error, {:network, _}} ->
            {:noreply,
             assign(
               socket,
               :inference_form_error,
               "Couldn't reach " <>
                 provider_label(provider) <> " to validate the key. Try again in a moment."
             )}

          {:error, {:provider_http, status}} ->
            {:noreply,
             assign(
               socket,
               :inference_form_error,
               provider_label(provider) <>
                 " returned HTTP " <> Integer.to_string(status) <> ". Try again."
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

  # Promo / comp redemption may have skipped Stripe Checkout, which
  # means no `customers` row exists yet for the payor. Mint one so
  # the BYOK key has somewhere to land.
  #
  # TODO: confirm this is the right behavior with the promo flow once
  # wired up. If the promo redemption controller already inserts a
  # `customers` row (synthetic `stripe_customer_id`), this can become
  # a plain lookup.
  defp ensure_customer!(socket) do
    case socket.assigns.customer do
      nil ->
        # The synthetic id ("comp_<user_id>") satisfies the NOT NULL +
        # unique index on stripe_customer_id without claiming to be a
        # real Stripe Customer. If the user later goes through Checkout,
        # `Customers.ensure_for_user/2` is idempotent and won't overwrite
        # the synthetic id.
        case Customers.ensure_for_user(socket.assigns.user, "comp_#{socket.assigns.user.id}") do
          {:ok, customer} -> customer
          {:error, _} -> nil
        end

      customer ->
        customer
    end
  end

  defp provider_label("anthropic"), do: "Anthropic"
  defp provider_label("openai"), do: "OpenAI"
  defp provider_label(other), do: to_string(other)

  defp parse_id(id) when is_binary(id) do
    case Integer.parse(id) do
      {n, ""} -> n
      _ -> nil
    end
  end

  defp parse_id(_), do: nil

  # ── Render ──────────────────────────────────────────────────────

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh bg-base-100 text-base-content flex flex-col">
      <header class="max-w-3xl mx-auto w-full px-6 pt-8">
        <.link navigate={~p"/workspace"} class="display text-2xl tracking-tight">
          gbrain
        </.link>
      </header>

      <main id="main-content" class="flex-1">
        <div class="max-w-xl mx-auto w-full px-6 pt-16 pb-16">
          <GBrainWeb.Layouts.flash_group flash={@flash} />

          <.page_header eyebrow="Activate" title="Add your API key">
            <:subtitle>
              {@harness.name} runs on a key you provide. Paste your Anthropic
              or OpenAI key. We validate it with your provider, store it
              encrypted, and use it for every chat from this brain. Replace
              or remove it any time on your <.link
                navigate={~p"/workspace/account#api-key"}
                class="underline underline-offset-4 decoration-base-content/30 hover:decoration-base-content/70 transition-colors"
              >account page</.link>.
            </:subtitle>
          </.page_header>

          <.form
            for={%{}}
            as={:inference}
            phx-submit="save-inference-key"
            phx-change="clear-error"
            class="mt-10 space-y-6"
          >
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
                class="mt-2 block w-full bg-transparent border-0 border-b border-base-content/15 focus:border-base-content/60 focus:outline-none focus:ring-0 px-0 py-3 text-base min-h-[44px]"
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
                API key
              </label>
              <input
                id="inference_key"
                type="password"
                name="inference[key]"
                autocomplete="off"
                spellcheck="false"
                placeholder="sk-…"
                class="mt-2 block w-full bg-transparent border-0 border-b border-base-content/15 focus:border-base-content/60 focus:outline-none focus:ring-0 px-0 py-3 text-base font-mono min-h-[44px]"
              />
            </div>

            <p
              :if={@inference_form_error}
              role="alert"
              aria-live="polite"
              class="text-sm text-error"
            >
              {@inference_form_error}
            </p>

            <div class="flex justify-end pt-2">
              <.primary_button>Save key</.primary_button>
            </div>
          </.form>

          <p class="mt-12 text-sm text-base-content/45">
            Signed in as {@user.email}.
            <.link
              href={~p"/session"}
              method="delete"
              class="ml-1 underline underline-offset-4 decoration-base-content/20 hover:decoration-base-content/60 transition-colors"
            >
              Sign out
            </.link>
          </p>
        </div>
      </main>
    </div>
    """
  end
end
