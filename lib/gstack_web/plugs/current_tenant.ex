defmodule GStackWeb.Plugs.CurrentTenant do
  @moduledoc """
  Session-scoped "who owns the brain being viewed right now" plug.

  Phase 4 replaces this with a real auth plug (users → tenants). Until
  then, we key a brain to the session so a visitor can name one, come back
  later, and still find it — no login required for the prototype.

  Also carries a short-lived `pitched_ability_id` — the ability a user
  clicked before provisioning — so the first thing they see on /brain is
  the ability they came in for, not a generic pitch.

  Assigns:
    * `:current_tenant` — %Tenant{} or nil
    * `:pitched_ability_id` — string or nil
  """

  import Plug.Conn

  alias GStack.Tenants

  @session_key "current_tenant_slug"
  @pitched_ability_key "pitched_ability_id"

  def init(opts), do: opts

  def call(conn, _opts) do
    slug = get_session(conn, @session_key)
    tenant = slug && Tenants.get_by_slug(slug)

    conn
    |> assign(:current_tenant, tenant)
    |> assign(:pitched_ability_id, get_session(conn, @pitched_ability_key))
  end

  @doc "Pin this tenant to the session. Returns the conn."
  def put_current_tenant(conn, %{slug: slug}),
    do: put_session(conn, @session_key, slug)

  @doc "Unpin the current tenant from the session."
  def clear_current_tenant(conn) do
    conn
    |> delete_session(@session_key)
    |> delete_session(@pitched_ability_key)
  end

  @doc "Remember the ability a visitor arrived with — consumed on first /brain view."
  def put_pitched_ability(conn, ability_id) when is_binary(ability_id),
    do: put_session(conn, @pitched_ability_key, ability_id)

  def put_pitched_ability(conn, _), do: conn

  @doc "Clear the pitched ability from the session."
  def clear_pitched_ability(conn),
    do: delete_session(conn, @pitched_ability_key)

  @doc "Read the session slug (without a tenant lookup). Used by LiveViews."
  def session_slug(%{} = session), do: Map.get(session, @session_key)

  @doc "Read the pitched ability id from a raw session map."
  def session_pitched_ability(%{} = session), do: Map.get(session, @pitched_ability_key)
end
