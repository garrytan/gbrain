defmodule GStackWeb.OrgDashboardLive do
  @moduledoc """
  The org's home: list of brains, click to open one. V1 is read-only —
  no member management, no settings. Brains are added by clicking
  abilities on the homepage; the only thing that happens here is
  "see what brains you have, click to open one."
  """

  use GStackWeb, :live_view

  alias GStack.{Brains, Orgs}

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
         |> redirect(to: ~p"/")}

      not Orgs.member?(org, user) ->
        {:ok,
         socket
         |> put_flash(:error, "You don't have access to that org.")
         |> redirect(to: ~p"/")}

      true ->
        {:ok,
         socket
         |> assign(:page_title, org.name)
         |> assign(:org, org)
         |> assign(:brains, Brains.list_for_org(org))}
    end
  end

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh flex flex-col">
      <header class="max-w-3xl mx-auto w-full px-6 pt-8 flex items-center justify-between">
        <hgroup>
          <h1 class="display text-3xl tracking-tight">{@org.name}</h1>
        </hgroup>
        <.link navigate={~p"/"} class="text-sm opacity-60 hover:opacity-100">
          ← Home
        </.link>
      </header>

      <main class="flex-1 max-w-3xl mx-auto w-full px-6 pt-12 pb-16">
        <h2 class="display text-xl mb-4">Brains</h2>

        <div
          :if={@brains == []}
          class="rounded-lg border border-base-content/10 p-8 text-center"
        >
          <p class="text-base-content/70">No brains yet.</p>
          <.link navigate={~p"/"} class="mt-3 inline-block text-sm text-primary hover:underline">
            Browse abilities to set one up →
          </.link>
        </div>

        <ul :if={@brains != []} class="space-y-2">
          <li
            :for={b <- @brains}
            class="border border-base-content/10 rounded-lg px-4 py-3"
          >
            <p class="display">{b.name}</p>
          </li>
        </ul>
      </main>
    </div>
    """
  end
end
