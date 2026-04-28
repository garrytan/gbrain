defmodule GBrainWeb.Plugs.CurrentOrg do
  @moduledoc """
  Looks up the current user's first org and assigns `:current_org`.
  Runs after `FetchCurrentUser` in the `:browser` pipeline.

  V1: takes the first org. When users are routinely in multiple orgs,
  this should read a session-scoped "active org" preference instead.
  """

  import Plug.Conn

  alias GBrain.Orgs

  def init(opts), do: opts

  def call(conn, _opts) do
    org =
      case conn.assigns[:current_user] do
        nil ->
          nil

        user ->
          case Orgs.list_for_user(user) do
            [%{org: org} | _] -> org
            _ -> nil
          end
      end

    assign(conn, :current_org, org)
  end
end
