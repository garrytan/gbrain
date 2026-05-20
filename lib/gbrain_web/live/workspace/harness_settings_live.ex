defmodule GBrainWeb.Workspace.HarnessSettingsLive do
  @moduledoc """
  Brain settings page — admin-only — surfaces metadata about the
  brain (name, created), exposes a rename form, and houses the
  Danger Zone with the link to the brain's destruction confirmation.
  """

  use GBrainWeb, :live_view

  alias GBrain.Harnesses.Harness
  alias GBrain.{Credits, Harnesses, Orgs, Plans}
  alias GBrainWeb.Workspace.HarnessAccess
  import GBrainWeb.Workspace.HarnessSidebar.Components
  import GBrainWeb.Workspace.UI

  @impl true
  def mount(%{"harness_id" => harness_id}, _session, socket) do
    user = socket.assigns[:current_user]

    with {:ok, harness, org} <- HarnessAccess.authorize(user, harness_id),
         true <- Orgs.admin?(org, user) || {:not_admin, org} do
      harness = Harnesses.with_runtime(harness)
      plan = resolve_plan(harness)
      period = Credits.current_period_for(harness)
      org_credits = org.customer_credits_cents || 0

      {:ok,
       socket
       |> assign(:page_title, "#{harness.name} — Settings")
       |> assign(:user, user)
       |> assign(:harness, harness)
       |> assign(:org, org)
       |> assign(:status, Harnesses.derive_status(harness))
       |> assign(:name_form, name_form(harness))
       |> assign(:plan, plan)
       |> assign(:period, period)
       |> assign(:org_credits_cents, org_credits)}
    else
      {:redirect, path, msg} ->
        {:ok, socket |> put_flash(:error, msg) |> redirect(to: path)}

      {:not_admin, org} ->
        {:ok,
         socket
         |> put_flash(:error, "Only org admins can manage agent settings.")
         |> redirect(to: ~p"/workspace/orgs/#{org.id}")}
    end
  end

  @impl true
  def handle_event("validate_name", %{"harness" => params}, socket) do
    changeset =
      socket.assigns.harness
      |> Harness.update_changeset(params)
      |> Map.put(:action, :validate)

    {:noreply, assign(socket, :name_form, to_form(changeset))}
  end

  @impl true
  def handle_event("rename", %{"harness" => params}, socket) do
    case Harnesses.update(socket.assigns.harness, params) do
      {:ok, harness} ->
        harness = Harnesses.with_runtime(harness)

        {:noreply,
         socket
         |> assign(:harness, harness)
         |> assign(:page_title, "#{harness.name} — Settings")
         |> assign(:name_form, name_form(harness))
         |> put_flash(:info, "Renamed.")}

      {:error, changeset} ->
        {:noreply, assign(socket, :name_form, to_form(changeset))}
    end
  end

  defp name_form(harness) do
    harness
    |> Harness.update_changeset(%{})
    |> to_form()
  end

  # Plan resolution for the settings page. Prefers the entitlement's
  # stamped `plan_id`; falls back to "explorer" the same way
  # `Harnesses.resolve_plan_for_harness/1` does, so a legacy
  # nil-plan_id entitlement still renders a sensible billing section.
  defp resolve_plan(%Harness{entitlement: %{plan_id: id}}) when is_binary(id) and id != "" do
    Plans.get(id) || Plans.get("explorer")
  end

  defp resolve_plan(_), do: Plans.get("explorer")

  # Format cents as a `$NN.CC` string. Mirrors `org_billing_live`'s
  # private helper — duplicated rather than extracted because the
  # two pages have no other shared concerns and a shared formatter
  # module would be premature.
  defp dollars(cents) when is_integer(cents) do
    sign = if cents < 0, do: "-", else: ""
    abs = abs(cents)

    "#{sign}$#{div(abs, 100)}.#{rem(abs, 100) |> Integer.to_string() |> String.pad_leading(2, "0")}"
  end

  defp dollars(_), do: "$0.00"

  @impl true
  def render(assigns) do
    ~H"""
    <div class="h-dvh flex bg-base-100 text-base-content">
      <.sidebar user={@user} harness={@harness} status={@status} section={:settings} />

      <main id="main-content" class="flex-1 min-w-0 overflow-y-auto">
        <.mobile_brain_topbar
          user={@user}
          harness={@harness}
          status={@status}
          section={:settings}
        />

        <div class="max-w-4xl mx-auto px-6 sm:px-10 pt-12 pb-24">
          <.page_header title="Settings">
            <:subtitle>Manage this agent.</:subtitle>
          </.page_header>

          <section class="mt-12" aria-labelledby="settings-name">
            <h2 id="settings-name" class="display text-xl tracking-tight">Name</h2>
            <p class="text-sm text-base-content/60 mt-1">
              How this agent shows up in your workspace.
            </p>

            <.form
              for={@name_form}
              phx-change="validate_name"
              phx-submit="rename"
              class="mt-4 flex flex-col sm:flex-row gap-3 sm:items-start"
            >
              <div class="flex-1">
                <input
                  type="text"
                  id={@name_form[:name].id}
                  name={@name_form[:name].name}
                  value={Phoenix.HTML.Form.input_value(@name_form, :name)}
                  autocomplete="off"
                  spellcheck="false"
                  aria-label="Agent name"
                  aria-invalid={@name_form[:name].errors != [] && "true"}
                  aria-describedby={@name_form[:name].errors != [] && "name-error"}
                  class="block w-full rounded-md border border-base-content/20 bg-base-100 px-3.5 py-2.5 text-base focus:border-base-content/55 focus:outline-none focus:ring-1 focus:ring-base-content/20 transition-colors"
                />
                <p
                  :for={{msg, _} <- @name_form[:name].errors}
                  id="name-error"
                  class="mt-1.5 text-xs text-error"
                >
                  {msg}
                </p>
              </div>
              <.primary_button>Save</.primary_button>
            </.form>
          </section>

          <section class="mt-14" aria-labelledby="settings-details">
            <h2 id="settings-details" class="display text-xl tracking-tight">Details</h2>
            <dl class="mt-4 grid grid-cols-[max-content_1fr] gap-x-8 gap-y-3 text-sm">
              <dt class="text-base-content/55">Created</dt>
              <dd>{Calendar.strftime(@harness.inserted_at, "%B %-d, %Y")}</dd>
            </dl>
          </section>

          <section class="mt-14" aria-labelledby="settings-billing">
            <h2 id="settings-billing" class="display text-xl tracking-tight">Billing</h2>
            <p class="text-sm text-base-content/60 mt-1">
              What this brain costs to run and how it's billed.
            </p>

            <dl class="mt-4 grid grid-cols-[max-content_1fr] gap-x-8 gap-y-3 text-sm">
              <dt class="text-base-content/55">Plan</dt>
              <dd>{@plan.name}</dd>

              <%= if @plan.stripe.price_cents > 0 do %>
                <dt class="text-base-content/55">Monthly</dt>
                <dd>{dollars(@plan.stripe.price_cents)} / month</dd>
              <% end %>
            </dl>

            <%= if @plan.inference.customer_key do %>
              <%!--
                BYOK brain: customer's provider key bills them direct.
                We don't see usage numbers; when their provider returns
                quota errors, route them to the right place to fix it.
              --%>
              <div class="mt-6 text-sm">
                <p>
                  This brain's usage bills directly to your Anthropic or OpenAI
                  account, using the key you provided.
                </p>
                <p class="mt-2 text-base-content/70">
                  Errors about quotas or rate limits come from your provider, not from gbrain.
                  Check your provider's usage dashboard to sort them out.
                </p>
                <ul class="mt-3 flex flex-wrap gap-x-6 gap-y-2">
                  <li>
                    <a
                      href="https://console.anthropic.com/settings/limits"
                      target="_blank"
                      rel="noopener"
                      class="underline underline-offset-4 hover:text-primary"
                    >
                      Anthropic console
                    </a>
                  </li>
                  <li>
                    <a
                      href="https://platform.openai.com/usage"
                      target="_blank"
                      rel="noopener"
                      class="underline underline-offset-4 hover:text-primary"
                    >
                      OpenAI usage
                    </a>
                  </li>
                </ul>
              </div>
            <% else %>
              <%!--
                Platform brain: gbrain bills the inference. Show this
                period's allowance + consumed + remaining, plus the
                org-level credit balance with a link out to the full
                billing surface for history and top-ups.
              --%>
              <dl class="mt-6 grid grid-cols-[max-content_1fr] gap-x-8 gap-y-3 text-sm">
                <%= if @period do %>
                  <dt class="text-base-content/55">This billing period</dt>
                  <dd>
                    {Calendar.strftime(@period.period_start_at, "%b %-d")} – {Calendar.strftime(
                      @period.period_end_at,
                      "%b %-d, %Y"
                    )}
                  </dd>

                  <dt class="text-base-content/55">Budget this period</dt>
                  <dd>
                    {dollars(@period.allowance_cents - @period.consumed_cents)}
                    <span class="text-base-content/55">
                      remaining of {dollars(@period.allowance_cents)}
                    </span>
                  </dd>
                <% else %>
                  <dt class="text-base-content/55">Budget this period</dt>
                  <dd class="text-base-content/55">
                    No budget configured for this period yet.
                  </dd>
                <% end %>

                <dt class="text-base-content/55">Org credits</dt>
                <dd>
                  {dollars(@org_credits_cents)} available
                  <span class="text-base-content/45 mx-2" aria-hidden="true">·</span>
                  <.link
                    navigate={~p"/workspace/orgs/#{@org.id}/billing"}
                    class="underline underline-offset-4 hover:text-primary"
                  >
                    history & top up
                  </.link>
                </dd>
              </dl>
            <% end %>
          </section>

          <.danger_zone
            label="Delete agent"
            navigate={~p"/workspace/harnesses/#{@harness.id}/confirmation?intent=destroy"}
          >
            Destroying this agent permanently erases its chat history and
            harness, cancels its Stripe subscription, and removes its
            compute. Other agents in this org are unaffected.
          </.danger_zone>
        </div>
      </main>
    </div>
    """
  end
end
