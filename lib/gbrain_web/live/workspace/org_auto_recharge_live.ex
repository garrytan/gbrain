defmodule GBrainWeb.Workspace.OrgAutoRechargeLive do
  @moduledoc """
  Auto-recharge configuration at
  `/workspace/orgs/:org_id/billing/auto-recharge`.

  Used to live inline at the top of the billing page. Split out so
  the billing surface stays a status overview (credits balance,
  brain allowances, recent activity) and the form gets the room it
  needs.

  Admin-only — non-admin members can view the billing overview but
  shouldn't be flipping the recharge toggle for the whole org.
  """

  use GBrainWeb, :live_view

  alias GBrain.Orgs
  alias GBrain.Repo
  alias GBrainWeb.Workspace.Layout
  import GBrainWeb.Workspace.UI

  @impl true
  def mount(%{"org_id" => org_id_str}, _session, socket) do
    user = socket.assigns[:current_user]

    org =
      case Integer.parse(org_id_str) do
        {id, ""} -> Orgs.get(id)
        _ -> nil
      end

    cond do
      is_nil(user) ->
        {:ok,
         socket
         |> put_flash(:error, "Sign in to view your billing.")
         |> redirect(to: ~p"/")}

      is_nil(org) ->
        {:ok,
         socket
         |> put_flash(:error, "Workspace not found.")
         |> redirect(to: ~p"/workspace")}

      not Orgs.member?(org, user) ->
        {:ok,
         socket
         |> put_flash(:error, "You don't have access to that workspace.")
         |> redirect(to: ~p"/workspace")}

      not Orgs.admin?(org, user) ->
        {:ok,
         socket
         |> put_flash(:error, "Only admins can change auto-recharge settings.")
         |> redirect(to: ~p"/workspace/orgs/#{org.id}/billing")}

      true ->
        {:ok, assign_state(socket, org, user)}
    end
  end

  defp assign_state(socket, org, user) do
    socket
    |> assign(:page_title, "Auto-recharge — #{org.name}")
    |> assign(:user, user)
    |> assign(:org, org)
    |> assign(:current_user_is_admin?, true)
    |> assign(:threshold_input, dollars_string(org.auto_recharge_below_cents))
  end

  @impl true
  def handle_event("toggle_auto_recharge", _params, socket) do
    new_value = !socket.assigns.org.auto_recharge_enabled

    {:ok, org} =
      socket.assigns.org
      |> Ecto.Changeset.change(auto_recharge_enabled: new_value)
      |> Repo.update()

    {:noreply, assign(socket, :org, org)}
  end

  @impl true
  def handle_event("update_threshold", %{"threshold_dollars" => str}, socket) do
    case parse_dollars(str) do
      {:ok, cents} ->
        {:ok, org} =
          socket.assigns.org
          |> Ecto.Changeset.change(auto_recharge_below_cents: cents)
          |> Repo.update()

        {:noreply,
         socket
         |> assign(:org, org)
         |> assign(:threshold_input, dollars_string(cents))
         |> put_flash(:info, "Auto-recharge threshold saved.")}

      :error ->
        {:noreply, put_flash(socket, :error, "Enter a whole-dollar amount.")}
    end
  end

  defp dollars_string(cents) when is_integer(cents), do: Integer.to_string(div(cents, 100))

  defp parse_dollars(str) when is_binary(str) do
    str = String.trim(str)

    case Integer.parse(str) do
      {n, ""} when n >= 0 -> {:ok, n * 100}
      _ -> :error
    end
  end

  defp parse_dollars(_), do: :error

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh flex flex-col">
      <Layout.header
        current_user={@user}
        current_org={@org}
        current_user_is_admin?={@current_user_is_admin?}
        current_membership={@current_membership}
        other_memberships={@other_memberships}
      />

      <main id="main-content" class="flex-1 max-w-3xl mx-auto w-full px-6 pt-12 pb-16">
        <GBrainWeb.Layouts.flash_group flash={@flash} />

        <nav class="text-sm" aria-label="Breadcrumb">
          <.link
            navigate={~p"/workspace/orgs/#{@org.id}/billing"}
            class="text-base-content/55 hover:text-base-content underline underline-offset-4 decoration-base-content/25 hover:decoration-base-content/60 transition-colors"
          >
            ← Back to billing
          </.link>
        </nav>

        <h1 class="display text-4xl md:text-5xl tracking-tight mt-6 leading-[1.05]">
          Auto-recharge
        </h1>

        <p class="mt-4 text-base text-base-content/65 max-w-prose leading-relaxed">
          When your credit balance drops below the threshold, we automatically
          buy another $100 on your saved card. Turn off if you'd rather we
          pause your brains until you top up manually.
        </p>

        <div class="mt-10 flex flex-col sm:flex-row gap-6 sm:items-end">
          <div>
            <p class="text-xs tracking-[0.18em] uppercase opacity-60 mb-2">Status</p>
            <button
              type="button"
              phx-click="toggle_auto_recharge"
              aria-pressed={"#{@org.auto_recharge_enabled}"}
              class={[
                "min-h-[44px] px-5 rounded-full border text-sm font-medium transition-colors",
                if(@org.auto_recharge_enabled,
                  do: "bg-base-content text-base-100 border-base-content",
                  else: "border-base-content/30 text-base-content hover:border-base-content/60"
                )
              ]}
            >
              {if @org.auto_recharge_enabled,
                do: "On — recharge automatically",
                else: "Off — pause when out"}
            </button>
          </div>

          <form
            phx-submit="update_threshold"
            class="flex items-end gap-3"
          >
            <div>
              <label
                for="threshold_input"
                class="block text-xs tracking-[0.18em] uppercase opacity-60 mb-2"
              >
                Recharge when below
              </label>
              <div class="flex items-center gap-2">
                <span class="text-base text-base-content/65">$</span>
                <input
                  type="text"
                  id="threshold_input"
                  name="threshold_dollars"
                  value={@threshold_input}
                  inputmode="numeric"
                  class="block w-24 rounded-md border border-base-content/20 bg-base-100 px-3 py-2 text-base focus:border-base-content/55 focus:outline-none focus:ring-1 focus:ring-base-content/20"
                />
              </div>
            </div>
            <.primary_button>Save</.primary_button>
          </form>
        </div>

        <%= if @org.credit_frozen do %>
          <p class="mt-6 text-sm text-error">
            Credit operations are paused on this workspace {if @org.credit_frozen_reason,
              do: "(#{@org.credit_frozen_reason})",
              else: ""}. Contact support to clear.
          </p>
        <% end %>
      </main>
    </div>
    """
  end
end
