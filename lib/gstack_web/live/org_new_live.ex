defmodule GStackWeb.OrgNewLive do
  @moduledoc """
  Post-signup flow: create your first org. Required before anything else
  in the app — orgs own brains and members.
  """

  use GStackWeb, :live_view

  alias GStack.Orgs
  alias GStack.Orgs.Org

  @impl true
  def mount(_params, _session, socket) do
    case socket.assigns[:current_user] do
      nil ->
        {:ok,
         socket
         |> put_flash(:error, "Please sign in to create an org.")
         |> redirect(to: ~p"/")}

      _user ->
        changeset = Org.create_changeset(%{})

        {:ok,
         socket
         |> assign(:page_title, "Create your org")
         |> assign(:form, to_form(changeset))}
    end
  end

  @impl true
  def handle_event("validate", %{"org" => params}, socket) do
    changeset =
      params
      |> Org.create_changeset()
      |> Map.put(:action, :validate)

    {:noreply, assign(socket, :form, to_form(changeset))}
  end

  @impl true
  def handle_event("save", %{"org" => params}, socket) do
    user = socket.assigns.current_user

    case Orgs.create_with_owner(user, params) do
      {:ok, org} ->
        {:noreply,
         socket
         |> put_flash(:info, "Welcome to #{org.name}.")
         |> redirect(to: ~p"/orgs/#{org.slug}")}

      {:error, changeset} ->
        {:noreply, assign(socket, :form, to_form(changeset))}
    end
  end

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh flex flex-col">
      <main class="flex-1 max-w-md mx-auto w-full px-6 pt-16">
        <hgroup>
          <h1 class="display text-3xl md:text-4xl leading-[1.08] tracking-tight">
            Create your org<span class="display-italic">.</span>
          </h1>
          <p class="mt-2 text-base-content/70">
            An org owns brains and includes the people who can use them.
          </p>
        </hgroup>

        <.form for={@form} phx-change="validate" phx-submit="save" class="mt-10 space-y-5">
          <.input field={@form[:name]} label="Name" placeholder="My Team" autofocus />
          <.input field={@form[:slug]} label="URL slug" placeholder="my-team" />
          <p class="text-xs text-base-content/50 -mt-3">
            Used in URLs. Lowercase letters, numbers, dashes.
          </p>
          <button type="submit" class="btn btn-primary rounded-full h-12 px-7">
            Create org <span class="display-italic ml-1">→</span>
          </button>
        </.form>
      </main>
    </div>
    """
  end
end
