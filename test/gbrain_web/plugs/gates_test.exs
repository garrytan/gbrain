defmodule GBrainWeb.Plugs.GatesTest do
  use ExUnit.Case, async: false

  import Plug.Test

  alias GBrainWeb.Plugs.Gates

  # ── test gates ────────────────────────────────────────────────────
  # Defined inline — they're only meaningful in the runner's tests
  # and shouldn't pollute the public registry.

  defmodule MarkerA do
    def init(opts), do: opts

    def call(conn, _opts) do
      Plug.Conn.put_private(
        conn,
        :touched,
        [:marker_a | conn.private[:touched] || []]
      )
    end
  end

  defmodule MarkerB do
    def init(opts), do: opts

    def call(conn, _opts) do
      Plug.Conn.put_private(
        conn,
        :touched,
        [:marker_b | conn.private[:touched] || []]
      )
    end
  end

  defmodule HaltImmediately do
    def init(opts), do: opts

    def call(conn, _opts) do
      conn
      |> Plug.Conn.send_resp(403, "halted")
      |> Plug.Conn.halt()
    end
  end

  @registry %{
    marker_a: MarkerA,
    marker_b: MarkerB,
    halt_immediately: HaltImmediately
  }

  defp resolver(name), do: Map.get(@registry, name)

  defp run(conn, gates) do
    Application.put_env(:gbrain, :gates, gates)
    opts = Gates.init(registry: &resolver/1)
    Gates.call(conn, opts)
  end

  setup do
    prior = Application.get_env(:gbrain, :gates)

    on_exit(fn ->
      if prior == nil,
        do: Application.delete_env(:gbrain, :gates),
        else: Application.put_env(:gbrain, :gates, prior)
    end)

    {:ok, conn: conn(:get, "/")}
  end

  describe "no-op behavior" do
    test "passes the conn through unchanged when no gates are active", %{conn: conn} do
      out = run(conn, [])
      refute out.halted
      assert is_nil(out.private[:touched])
    end
  end

  describe "ordering and short-circuit" do
    test "runs gates in declared order", %{conn: conn} do
      out = run(conn, [:marker_a, :marker_b])
      # last invoked is at the head of the touched list
      assert out.private[:touched] == [:marker_b, :marker_a]
    end

    test "halts the chain when a gate halts", %{conn: conn} do
      out = run(conn, [:halt_immediately, :marker_a])
      assert out.halted
      assert out.status == 403
      assert is_nil(out.private[:touched])
    end

    test "earlier gates that ran before the halt still left their effect", %{conn: conn} do
      out = run(conn, [:marker_a, :halt_immediately, :marker_b])
      assert out.halted
      assert out.private[:touched] == [:marker_a]
    end
  end

  describe "init/1" do
    test "accepts a custom registry function" do
      opts = Gates.init(registry: &resolver/1)
      assert is_function(opts.registry, 1)
    end

    test "default registry is the module's gate_module/1" do
      opts = Gates.init([])
      assert is_function(opts.registry, 1)
    end
  end

  describe "default gate registry (gate_module/1)" do
    test "raises with a helpful message for unknown gates" do
      err = assert_raise RuntimeError, fn -> Gates.gate_module(:bogus) end
      assert err.message =~ "Unknown gate"
      assert err.message =~ ":bogus"
    end
  end
end
