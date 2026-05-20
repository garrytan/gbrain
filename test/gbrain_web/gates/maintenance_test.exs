defmodule GBrainWeb.Gates.MaintenanceTest do
  @moduledoc """
  Unit coverage for `GBrainWeb.Gates.Maintenance.call/2`.

  When the `:maintenance` gate is active, gated routes redirect to
  `/maintenance`. Admin users bypass so the team can keep operating
  during the outage.
  """

  use GBrainWeb.ConnCase, async: false

  alias GBrain.Accounts
  alias GBrainWeb.Gates.Maintenance, as: Gate

  setup do
    prior = Application.get_env(:gbrain, :admin_emails)
    Application.put_env(:gbrain, :admin_emails, ["admin@example.test"])

    on_exit(fn ->
      if prior == nil,
        do: Application.delete_env(:gbrain, :admin_emails),
        else: Application.put_env(:gbrain, :admin_emails, prior)
    end)

    :ok
  end

  defp assign_user(conn, user), do: Plug.Conn.assign(conn, :current_user, user)

  describe "call/2" do
    test "anonymous request: halts and redirects to /maintenance", %{conn: conn} do
      out = conn |> assign_user(nil) |> Gate.call([])

      assert out.halted
      assert redirected_to(out) == "/maintenance"
    end

    test "non-admin user: halts and redirects to /maintenance", %{conn: conn} do
      user = Accounts.find_or_create_user_by_email!("regular@example.com")
      out = conn |> assign_user(user) |> Gate.call([])

      assert out.halted
      assert redirected_to(out) == "/maintenance"
    end

    test "admin user: passes through (bypass during outage)", %{conn: conn} do
      user = Accounts.find_or_create_user_by_email!("admin@example.test")
      out = conn |> assign_user(user) |> Gate.call([])

      refute out.halted
      assert get_resp_header(out, "location") == []
    end

    test "emits a `:gbrain :gate :denied` telemetry event when denying", %{conn: conn} do
      handler_id = :erlang.unique_integer([:positive])
      parent = self()

      :telemetry.attach(
        handler_id,
        [:gbrain, :gate, :denied],
        fn _evt, measurements, metadata, _ ->
          send(parent, {:telemetry, measurements, metadata})
        end,
        nil
      )

      try do
        conn |> assign_user(nil) |> Gate.call([])
        assert_receive {:telemetry, %{count: 1}, %{gate: :maintenance}}, 500
      after
        :telemetry.detach(handler_id)
      end
    end
  end
end
