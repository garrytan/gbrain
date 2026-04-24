defmodule GStackWeb.BrainController do
  @moduledoc """
  Non-LiveView endpoints that mutate the session. LiveViews can't
  `put_session`, so the "provision a new brain" form posts here — we kick
  off provisioning, pin the tenant to the session, and redirect to the
  LiveView dashboard.

  The optional `ability` form param lets an ability page funnel directly
  into provisioning: we stash the ability id in the session so `/brain`
  can open on that ability specifically.
  """

  use GStackWeb, :controller

  alias GStack.{Abilities, Tenants}
  alias GStackWeb.Plugs.CurrentTenant

  @doc """
  Create a tenant and start provisioning. Brain names are auto-generated —
  we don't make the user pick one up front (they can rename later).
  """
  def begin(conn, params) do
    slug = generated_slug()

    case Tenants.provision(%{slug: slug, plan_id: "starter", region: "local"}) do
      {:ok, tenant} ->
        conn
        |> CurrentTenant.put_current_tenant(tenant)
        |> maybe_pitch_ability(params)
        |> redirect(to: ~p"/brain")

      {:error, %Ecto.Changeset{} = cs} ->
        conn
        |> put_flash(:error, error_summary(cs))
        |> redirect(to: ~p"/")
    end
  end

  def sign_out(conn, _params) do
    conn
    |> CurrentTenant.clear_current_tenant()
    |> delete_session(:user_id)
    |> redirect(to: ~p"/")
  end

  defp maybe_pitch_ability(conn, %{"ability" => id}) when is_binary(id) and id != "" do
    case Abilities.get(id) do
      nil -> conn
      %{id: valid_id} -> CurrentTenant.put_pitched_ability(conn, valid_id)
    end
  end

  defp maybe_pitch_ability(conn, _params), do: conn

  defp generated_slug, do: "brain-" <> random_suffix()

  defp random_suffix,
    do: :crypto.strong_rand_bytes(4) |> Base.encode16(case: :lower)

  defp error_summary(%Ecto.Changeset{errors: errors}) do
    errors
    |> Enum.map_join(", ", fn {field, {msg, _}} -> "#{field} #{msg}" end)
  end
end
