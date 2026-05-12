defmodule GBrainWeb.MemoryProxyController do
  @moduledoc """
  Phoenix shim that delegates to `GBrainWeb.Plugs.MemoryProxy`. The
  actual auth + forward logic lives in the plug; this controller
  exists only because Phoenix's `forward` doesn't allow dynamic path
  segments and `post` expects a controller.

  Action names matter here. `Phoenix.Controller.Pipeline` overrides
  `call/2` to dispatch the action via `apply(__MODULE__, action, …)`,
  so an action named `:call` would shadow the dispatch entry point
  and every route in the controller would collapse onto the same
  handler. Hence `:mcp`, `:sse`, `:messages` — never `:call`.
  """

  use GBrainWeb, :controller

  def mcp(conn, _params) do
    GBrainWeb.Plugs.MemoryProxy.call(conn, [])
  end

  def sse(conn, _params) do
    GBrainWeb.Plugs.MemoryProxy.sse(conn, [])
  end

  def messages(conn, _params) do
    GBrainWeb.Plugs.MemoryProxy.messages(conn, [])
  end
end
