defmodule GStackWeb.Plugs.TenantBearerAuth do
  @moduledoc """
  Bearer-auth plug for the tenant-facing API. Matches the `Authorization:
  Bearer <token>` header against the tenant's stored `mcp_token_encrypted`.

  On success, assigns `:tenant` to conn.assigns.
  On failure, halts with 401.

  The tenant slug is taken from the `:slug` path param.
  """

  import Plug.Conn
  alias GStack.Tenants

  @behaviour Plug

  @impl Plug
  def init(opts), do: opts

  @impl Plug
  def call(conn, _opts) do
    with {:ok, token} <- extract_bearer(conn),
         slug when is_binary(slug) <- conn.path_params["slug"],
         %Tenants.Tenant{} = tenant <- Tenants.get_by_slug(slug),
         true <- constant_time_eq(tenant.mcp_token_encrypted, token) do
      assign(conn, :tenant, tenant)
    else
      _ -> unauthorized(conn)
    end
  end

  defp extract_bearer(conn) do
    case get_req_header(conn, "authorization") do
      ["Bearer " <> token] when byte_size(token) > 0 -> {:ok, token}
      _ -> :error
    end
  end

  defp constant_time_eq(nil, _), do: false
  defp constant_time_eq(_, nil), do: false

  defp constant_time_eq(stored, provided) when is_binary(stored) and is_binary(provided) do
    Plug.Crypto.secure_compare(stored, provided)
  end

  defp constant_time_eq(_, _), do: false

  defp unauthorized(conn) do
    conn
    |> put_resp_content_type("application/json")
    |> send_resp(401, ~s({"error":"unauthorized"}))
    |> halt()
  end
end
