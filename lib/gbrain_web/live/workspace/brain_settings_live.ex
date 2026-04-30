defmodule GBrainWeb.Workspace.BrainSettingsLive do
  @moduledoc """
  Brain settings page — admin-only — surfaces metadata about the
  brain (name, created), exposes a rename form, and houses the
  Danger Zone with the link to the brain's destruction confirmation.
  """

  use GBrainWeb, :live_view

  alias GBrain.Brains.Brain
  alias GBrain.{Brains, Orgs}
  alias GBrainWeb.Workspace.BrainAccess
  import GBrainWeb.Workspace.BrainSidebar.Components

  @impl true
  def mount(%{"brain_id" => brain_id}, _session, socket) do
    user = socket.assigns[:current_user]

    with {:ok, brain, org} <- BrainAccess.authorize(user, brain_id),
         true <- Orgs.admin?(org, user) || {:not_admin, org} do
      brain = Brains.with_runtime(brain)

      {:ok,
       socket
       |> assign(:page_title, "#{brain.name} — Settings")
       |> assign(:user, user)
       |> assign(:brain, brain)
       |> assign(:org, org)
       |> assign(:status, Brains.derive_status(brain))
       |> assign(:name_form, name_form(brain))}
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
  def handle_event("validate_name", %{"brain" => params}, socket) do
    changeset =
      socket.assigns.brain
      |> Brain.update_changeset(params)
      |> Map.put(:action, :validate)

    {:noreply, assign(socket, :name_form, to_form(changeset))}
  end

  @impl true
  def handle_event("rename", %{"brain" => params}, socket) do
    case Brains.update(socket.assigns.brain, params) do
      {:ok, brain} ->
        brain = Brains.with_runtime(brain)

        {:noreply,
         socket
         |> assign(:brain, brain)
         |> assign(:page_title, "#{brain.name} — Settings")
         |> assign(:name_form, name_form(brain))
         |> put_flash(:info, "Renamed.")}

      {:error, changeset} ->
        {:noreply, assign(socket, :name_form, to_form(changeset))}
    end
  end

  defp name_form(brain) do
    brain
    |> Brain.update_changeset(%{})
    |> to_form()
  end

  @impl true
  def render(assigns) do
    ~H"""
    <div class="h-dvh flex bg-base-100 text-base-content">
      <.sidebar user={@user} brain={@brain} org={@org} status={@status} section={:settings} />

      <main class="flex-1 min-w-0 overflow-y-auto">
        <.mobile_brain_topbar
          user={@user}
          brain={@brain}
          org={@org}
          status={@status}
          section={:settings}
        />

        <div class="max-w-2xl mx-auto px-6 sm:px-8 py-12 md:py-16">
          <header>
            <h1 class="display text-4xl tracking-tight">Settings</h1>
            <p class="text-base-content/60 mt-2">Manage this brain.</p>
          </header>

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
                  aria-label="Brain name"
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
              <button
                type="submit"
                class="inline-flex items-center justify-center min-h-[44px] px-5 rounded-md bg-base-content text-base-100 hover:bg-base-content/90 text-sm font-medium tracking-tight transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              >
                Save
              </button>
            </.form>
          </section>

          <section class="mt-14" aria-labelledby="settings-details">
            <h2 id="settings-details" class="display text-xl tracking-tight">Details</h2>
            <dl class="mt-4 grid grid-cols-[max-content_1fr] gap-x-8 gap-y-3 text-sm">
              <dt class="text-base-content/55">Created</dt>
              <dd>{Calendar.strftime(@brain.inserted_at, "%B %-d, %Y")}</dd>
            </dl>
          </section>

          <section
            class="mt-16 rounded-lg border border-error/25 bg-error/5 p-6 md:p-7"
            aria-labelledby="settings-danger"
          >
            <h2 id="settings-danger" class="display text-xl tracking-tight text-error">
              Danger zone
            </h2>
            <p class="text-sm text-base-content/80 mt-2 leading-relaxed max-w-prose">
              Destroying this brain permanently erases its chat history and
              memory, cancels its Stripe subscription, and removes its
              compute. Other brains in this org are unaffected.
            </p>
            <.link
              navigate={~p"/workspace/brains/#{@brain.id}/confirmation?intent=destroy"}
              class="mt-5 inline-flex items-center justify-center min-h-[44px] px-5 rounded-md border border-error/40 text-error hover:bg-error/10 text-sm font-medium tracking-tight transition-colors"
            >
              Delete brain
            </.link>
          </section>
        </div>
      </main>
    </div>
    """
  end
end
