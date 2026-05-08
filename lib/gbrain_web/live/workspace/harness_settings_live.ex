defmodule GBrainWeb.Workspace.HarnessSettingsLive do
  @moduledoc """
  Brain settings page — admin-only — surfaces metadata about the
  brain (name, created), exposes a rename form, and houses the
  Danger Zone with the link to the brain's destruction confirmation.
  """

  use GBrainWeb, :live_view

  alias GBrain.Harnesses.Harness
  alias GBrain.{Harnesses, Orgs}
  alias GBrainWeb.Workspace.HarnessAccess
  import GBrainWeb.Workspace.HarnessSidebar.Components
  import GBrainWeb.Workspace.UI

  @impl true
  def mount(%{"harness_id" => harness_id}, _session, socket) do
    user = socket.assigns[:current_user]

    with {:ok, harness, org} <- HarnessAccess.authorize(user, harness_id),
         true <- Orgs.admin?(org, user) || {:not_admin, org} do
      harness = Harnesses.with_runtime(harness)

      {:ok,
       socket
       |> assign(:page_title, "#{harness.name} — Settings")
       |> assign(:user, user)
       |> assign(:harness, harness)
       |> assign(:org, org)
       |> assign(:status, Harnesses.derive_status(harness))
       |> assign(:name_form, name_form(harness))}
    else
      {:redirect, path, msg} ->
        {:ok, socket |> put_flash(:error, msg) |> redirect(to: path)}

      {:not_admin, org} ->
        {:ok,
         socket
         |> put_flash(:error, "Only org admins can manage brain settings.")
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

        <div class="max-w-2xl mx-auto px-6 sm:px-8 py-12 md:py-16">
          <.page_header title="Settings">
            <:subtitle>Manage this harness.</:subtitle>
          </.page_header>

          <section class="mt-12" aria-labelledby="settings-name">
            <h2 id="settings-name" class="display text-xl tracking-tight">Name</h2>
            <p class="text-sm text-base-content/60 mt-1">
              How this brain shows up in your workspace.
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
                  aria-label="Harness name"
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

          <.danger_zone
            label="Delete brain"
            navigate={~p"/workspace/harnesses/#{@harness.id}/confirmation?intent=destroy"}
          >
            Destroying this brain permanently erases its chat history and
            memory, cancels its Stripe subscription, and removes its
            compute. Other harnesses in this org are unaffected.
          </.danger_zone>
        </div>
      </main>
    </div>
    """
  end
end
