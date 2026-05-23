defmodule GBrainWeb.Workspace.OrgRenameLive do
  @moduledoc """
  Workspace rename page at `/workspace/orgs/:id/settings/rename`.
  Admin-only.

  The rename form used to live inline at the top of
  `/workspace/orgs/:id/settings`. Splitting it out lets the
  settings page stay a pure hub of cards; this page gets the room
  it needs for the form, errors, and the breadcrumb back.
  """

  use GBrainWeb, :live_view

  alias GBrain.Orgs
  alias GBrain.Orgs.Org
  alias GBrainWeb.Workspace.Layout
  import GBrainWeb.Workspace.UI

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
    socket
    |> assign(:page_title, "Rename #{org.name}")
    |> assign(:user, user)
    |> assign(:org, org)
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
         |> assign(:page_title, "Rename #{org.name}")
         |> assign(:name_form, name_form(org))
         |> put_flash(:info, "Renamed.")
         |> redirect(to: ~p"/workspace/orgs/#{org.id}/settings")}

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
        current_membership={@current_membership}
        other_memberships={@other_memberships}
      />

      <main id="main-content" class="flex-1 max-w-3xl mx-auto w-full px-6 pt-12 pb-16">
        <GBrainWeb.Layouts.flash_group flash={@flash} />

        <nav class="text-sm" aria-label="Breadcrumb">
          <.link
            navigate={~p"/workspace/orgs/#{@org.id}/settings"}
            class="text-base-content/55 hover:text-base-content underline underline-offset-4 decoration-base-content/25 hover:decoration-base-content/60 transition-colors"
          >
            ← Back to {@org.name}
          </.link>
        </nav>

        <h1 class="display text-4xl md:text-5xl tracking-tight mt-6 leading-[1.05]">
          Rename workspace
        </h1>

        <p class="mt-4 text-base text-base-content/65 max-w-prose leading-relaxed">
          How this workspace shows up to everyone in it.
        </p>

        <.form
          for={@name_form}
          phx-change="validate_name"
          phx-submit="rename"
          class="mt-10 space-y-6"
        >
          <div>
            <label
              for={@name_form[:name].id}
              class="block text-xs tracking-[0.2em] uppercase opacity-60"
            >
              Workspace name
            </label>
            <input
              type="text"
              id={@name_form[:name].id}
              name={@name_form[:name].name}
              value={Phoenix.HTML.Form.input_value(@name_form, :name)}
              autocomplete="off"
              spellcheck="false"
              aria-invalid={@name_form[:name].errors != [] && "true"}
              aria-describedby={@name_form[:name].errors != [] && "name-error"}
              class="mt-2 block w-full display text-3xl md:text-4xl tracking-tight bg-transparent border-0 border-b border-base-content/15 focus:border-base-content/60 focus:outline-none focus:ring-0 px-0 py-2"
            />
            <p
              :for={{msg, _} <- @name_form[:name].errors}
              id="name-error"
              class="mt-2 text-sm text-error"
            >
              {msg}
            </p>
          </div>

          <div class="flex justify-end">
            <.primary_button>Save</.primary_button>
          </div>
        </.form>
      </main>
    </div>
    """
  end
end
