defmodule GStackWeb.LiveHelpers do
  @moduledoc """
  `on_mount` hooks for LiveViews in the public (tenant-owner) scope.
  """

  import Phoenix.Component

  alias GStack.{Accounts, Tenants}
  alias GStackWeb.Plugs.CurrentTenant

  @doc """
  Reads the session and assigns:
    * `:current_user` — the logged-in user (from user_id in session)
    * `:current_tenant` — the brain bound to this session or URL slug
    * `:pitched_ability_id` — the ability the user clicked before provisioning
  """
  def on_mount(:assign_current_tenant, params, session, socket) do
    user_id = session["user_id"]
    user = user_id && Accounts.get_user(user_id)

    slug = params["slug"] || CurrentTenant.session_slug(session)
    tenant = slug && Tenants.get_by_slug(slug)

    {:cont,
     socket
     |> assign(:current_user, user)
     |> assign(:current_tenant, tenant)
     |> assign(:pitched_ability_id, CurrentTenant.session_pitched_ability(session))}
  end
end
