defmodule GBrainWeb.MemoryProxyController do
  @moduledoc """
  Phoenix shim that delegates to `GBrainWeb.Plugs.MemoryProxy`. The
  actual auth + forward logic lives in the plug; this controller
  exists only because Phoenix's `forward` doesn't allow dynamic path
  segments and `post` expects a controller. The plug already takes a
  Plug.Conn and returns one — we just call it directly.
  """

  use GBrainWeb, :controller

  def call(conn, _params) do
    GBrainWeb.Plugs.MemoryProxy.call(conn, [])
  end
end
