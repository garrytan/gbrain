defmodule GBrainWeb.Workspace.BrainSettingsLive do
  @moduledoc """
  Brain settings page — admin-only — surfaces metadata about the
  brain (name, plan, created) and the Danger Zone with the link to
  the brain's destruction confirmation resource.

  V1 is read-only on the metadata side; the only action this page
  exposes is "Delete brain". When name/plan editing lands, it slots
  in here.
  """

  use GBrainWeb, :live_view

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
       |> assign(:status, Brains.derive_status(brain))}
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
  def render(assigns) do
    ~H"""
    <div class="h-dvh flex bg-base-100 text-base-content">
      <.sidebar user={@user} brain={@brain} status={@status} section={:settings} />

      <main class="flex-1 min-w-0 overflow-y-auto">
        <.mobile_brain_topbar
          user={@user}
          brain={@brain}
          status={@status}
          section={:settings}
        />
        <div class="max-w-2xl mx-auto px-6 sm:px-8 py-10">
          <h1 class="display text-3xl tracking-tight">Settings</h1>
          <p class="text-sm opacity-60 mt-1">
            Manage this brain.
          </p>

          <section class="mt-8">
            <h2 class="display text-lg tracking-tight">Details</h2>
            <dl class="mt-3 grid grid-cols-[max-content_1fr] gap-x-6 gap-y-2 text-sm">
              <dt class="opacity-60">Name</dt>
              <dd>{@brain.name}</dd>

              <dt class="opacity-60">Created</dt>
              <dd>{Calendar.strftime(@brain.inserted_at, "%b %-d, %Y")}</dd>
            </dl>
          </section>

          <section class="mt-12 border-t border-error/30 pt-8">
            <h2 class="display text-lg tracking-tight text-error">
              Danger zone
            </h2>
            <p class="text-sm mt-2 max-w-prose">
              Destroying this brain permanently erases its data, cancels
              its Stripe subscription, and removes its compute. Other
              brains in this org are unaffected.
            </p>
            <.link
              navigate={~p"/workspace/brains/#{@brain.id}/confirmation?intent=destroy"}
              class="mt-4 inline-flex items-center justify-center min-h-[44px] px-5 rounded border border-error/40 text-error hover:bg-error/5 text-sm font-medium tracking-tight transition-colors"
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
