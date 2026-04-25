defmodule GStackWeb.BrainNewLive do
  @moduledoc """
  Step before Stripe Checkout: pick a name + slug + plan tier for a new
  brain inside an org. Submit redirects to Stripe; the success handler
  creates the Brain row + entitlement and enqueues provisioning.
  """

  use GStackWeb, :live_view

  alias GStack.{Orgs, Plans}

  @impl true
  def mount(%{"org_slug" => slug}, _session, socket) do
    user = socket.assigns[:current_user]

    case user && Orgs.get_by_slug(slug) do
      nil ->
        {:ok,
         socket
         |> put_flash(:error, "Org not found.")
         |> redirect(to: ~p"/")}

      org ->
        cond do
          not Orgs.member?(org, user) ->
            {:ok,
             socket
             |> put_flash(:error, "You don't have access to that org.")
             |> redirect(to: ~p"/")}

          not Orgs.admin?(org, user) ->
            {:ok,
             socket
             |> put_flash(:error, "Only admins can create brains.")
             |> redirect(to: ~p"/orgs/#{org.slug}")}

          true ->
            {:ok,
             socket
             |> assign(:page_title, "New brain — #{org.name}")
             |> assign(:org, org)
             |> assign(:plans, Plans.all())
             |> assign(:form, to_form(%{"name" => "", "slug" => "", "plan_id" => ""}))}
        end
    end
  end

  @impl true
  def handle_event("validate", %{"brain" => params}, socket) do
    {:noreply, assign(socket, :form, to_form(params))}
  end

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh flex flex-col">
      <header class="max-w-3xl mx-auto w-full px-6 pt-8 flex items-center justify-between">
        <hgroup>
          <p class="text-sm text-base-content/60">{@org.name}</p>
          <h1 class="display text-3xl tracking-tight">New brain</h1>
        </hgroup>
        <.link navigate={~p"/orgs/#{@org.slug}"} class="text-sm opacity-60 hover:opacity-100">
          ← Cancel
        </.link>
      </header>

      <main class="flex-1 max-w-2xl mx-auto w-full px-6 pt-12 pb-16">
        <.form
          for={@form}
          method="post"
          action={~p"/checkout"}
          phx-change="validate"
          class="space-y-6"
        >
          <input type="hidden" name="org_slug" value={@org.slug} />

          <.input field={@form[:name]} label="Name" placeholder="SF Watch" autofocus />
          <.input field={@form[:slug]} label="URL slug" placeholder="sf-watch" />
          <p class="text-xs text-base-content/50 -mt-3">
            Used in URLs. Lowercase letters, numbers, dashes.
          </p>

          <fieldset class="space-y-3">
            <legend class="display text-base mb-2">Pick a plan</legend>
            <label
              :for={plan <- @plans}
              class="flex items-start gap-3 p-4 rounded-lg border border-base-content/10 has-[:checked]:border-primary has-[:checked]:bg-primary/5 cursor-pointer transition-colors"
            >
              <input
                type="radio"
                name="brain[plan_id]"
                value={plan.id}
                checked={Phoenix.HTML.Form.input_value(@form, :plan_id) == plan.id}
                class="mt-1"
              />
              <div class="flex-1">
                <div class="flex items-baseline justify-between">
                  <span class="display">{plan.title}</span>
                  <span class="text-sm tabular-nums">${plan.price_dollars}/mo</span>
                </div>
                <p class="text-sm text-base-content/60 mt-1">{plan.tagline}</p>
              </div>
            </label>
          </fieldset>

          <button type="submit" class="btn btn-primary rounded-full h-12 px-7">
            Continue to checkout <span class="display-italic ml-1">→</span>
          </button>
        </.form>
      </main>
    </div>
    """
  end
end
