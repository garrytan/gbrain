defmodule GStackWeb.LiveHelpers do
  @moduledoc """
  `on_mount` hooks for LiveViews in the public (tenant-owner) scope.
  """

  import Phoenix.Component

  alias GStack.Tenants
  alias GStackWeb.Plugs.CurrentTenant

  @doc """
  Reads the session (set by BrainController) and assigns:
    * `:current_tenant` — the brain bound to this session
    * `:pitched_ability_id` — the ability the user clicked before provisioning
  """
  def on_mount(:assign_current_tenant, _params, session, socket) do
    slug = CurrentTenant.session_slug(session)
    tenant = slug && Tenants.get_by_slug(slug)

    {:cont,
     socket
     |> assign(:current_tenant, tenant)
     |> assign(:pitched_ability_id, CurrentTenant.session_pitched_ability(session))}
  end
end
