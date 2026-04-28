defmodule GBrainWeb.ChannelCase do
  @moduledoc """
  This module defines the test case to be used by channel tests.

  Provides Phoenix.ChannelTest helpers + the SQL sandbox used by the
  rest of our test suite. Mirrors `GBrain.DataCase`'s sandbox setup.
  """

  use ExUnit.CaseTemplate
  use Boundary, top_level?: true, check: [in: false, out: false]

  using do
    quote do
      import Phoenix.ChannelTest
      import GBrainWeb.ChannelCase

      # The default endpoint for testing
      @endpoint GBrainWeb.Endpoint
    end
  end

  setup tags do
    pid = Ecto.Adapters.SQL.Sandbox.start_owner!(GBrain.Repo, shared: not tags[:async])
    on_exit(fn -> Ecto.Adapters.SQL.Sandbox.stop_owner(pid) end)
    :ok
  end
end
