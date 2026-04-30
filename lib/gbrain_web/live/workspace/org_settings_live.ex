defmodule GBrainWeb.Workspace.OrgSettingsLive do
  @moduledoc """
  Org settings page — admin-only — exposes a rename form for the org
  and surfaces read-only metadata (created date, member count). Sits
  alongside `/workspace/orgs/:id/members` as the second admin tab on
  the workspace header.
  """

  use GBrainWeb, :live_view

  alias GBrain.Orgs
  alias GBrain.Orgs.Org
  alias GBrainWeb.Workspace.Layout

  @impl true
  def mount(%{"org_id" => org_id}, _session, socket) do
    user = socket.assigns[:current_user]

    org =
      case Integer.parse(org_id) do
        {id, ""} -> Orgs.get(id)
        _ -> nil
      end

    cond do
      is_nil(user) ->
        {:ok,
         socket
         |> put_flash(:error, "Sign in to view this org.")
         |> redirect(to: ~p"/")}

      is_nil(org) ->
        {:ok,
         socket
         |> put_flash(:error, "Org not found.")
         |> redirect(to: ~p"/workspace")}

      not Orgs.member?(org, user) ->
        {:ok,
         socket
         |> put_flash(:error, "You don't have access to that org.")
         |> redirect(to: ~p"/workspace")}

      not Orgs.admin?(org, user) ->
        {:ok,
         socket
         |> put_flash(:error, "Only admins can edit org settings.")
         |> redirect(to: ~p"/workspace/orgs/#{org.id}")}

      true ->
        {:ok, assign_state(socket, org, user)}
    end
  end

  defp assign_state(socket, org, user) do
    members = Orgs.list_members(org)

    socket
    |> assign(:page_title, "#{org.name} — Settings")
    |> assign(:user, user)
    |> assign(:org, org)
    |> assign(:member_count, length(members))
    |> assign(:name_form, name_form(org))
  end

  @impl true
  def handle_event("validate_name", %{"org" => params}, socket) do
    changeset =
      socket.assigns.org
      |> Org.update_changeset(params)
      |> Map.put(:action, :validate)

    {:noreply, assign(socket, :name_form, to_form(changeset))}
  end

  @impl true
  def handle_event("rename", %{"org" => params}, socket) do
    case Orgs.update(socket.assigns.org, params) do
      {:ok, org} ->
        {:noreply,
         socket
         |> assign(:org, org)
         |> assign(:page_title, "#{org.name} — Settings")
         |> assign(:name_form, name_form(org))
         |> put_flash(:info, "Renamed.")}

      {:error, changeset} ->
        {:noreply, assign(socket, :name_form, to_form(changeset))}
    end
  end

  defp name_form(org) do
    org
    |> Org.update_changeset(%{})
    |> to_form()
  end

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh flex flex-col">
      <Layout.header
        current_user={@user}
        current_org={@org}
        current_user_is_admin?={true}
      />

      <main class="flex-1 max-w-2xl mx-auto w-full px-6 pt-12 pb-16">
        <p class="text-xs tracking-[0.2em] uppercase opacity-60">
          <.link navigate={~p"/workspace/orgs/#{@org.id}"} class="hover:text-base-content/80">
            {@org.name}
          </.link>
        </p>
        <header class="mt-1">
          <h1 class="display text-4xl tracking-tight">Settings</h1>
          <p class="text-base-content/60 mt-2">Manage this workspace.</p>
        </header>

        <section class="mt-12" aria-labelledby="settings-name">
          <h2 id="settings-name" class="display text-xl tracking-tight">Name</h2>
          <p class="text-sm text-base-content/60 mt-1">
            How this workspace shows up to everyone in it.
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
                aria-label="Workspace name"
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
            <dd>{Calendar.strftime(@org.inserted_at, "%B %-d, %Y")}</dd>
            <dt class="text-base-content/55">Members</dt>
            <dd>
              <.link
                navigate={~p"/workspace/orgs/#{@org.id}/members"}
                class="hover:underline"
              >
                {@member_count} {if @member_count == 1, do: "member", else: "members"}
              </.link>
            </dd>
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
            Disbanding this workspace permanently destroys every brain in it
            (chat history, agent memory, Stripe subscriptions), removes every
            member's access, and deletes the workspace itself. There is no
            recovery — even support can't undo it.
          </p>
          <.link
            navigate={~p"/workspace/orgs/#{@org.id}/confirmation?intent=destroy"}
            class="mt-5 inline-flex items-center justify-center min-h-[44px] px-5 rounded-md border border-error/40 text-error hover:bg-error/10 text-sm font-medium tracking-tight transition-colors"
          >
            Disband workspace
          </.link>
        </section>
      </main>
    </div>
    """
  end
end
