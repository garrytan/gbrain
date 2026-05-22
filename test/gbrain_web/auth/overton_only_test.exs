defmodule GBrainWeb.Auth.OvertonOnlyTest do
  @moduledoc """
  Unit coverage for `GBrainWeb.Auth.OvertonOnly`. The plug and the
  LiveView on_mount hook share the same admission predicate
  (`overton?/1`) — anyone whose email isn't `*@overton.xyz` gets a
  404 (so the gated routes don't advertise themselves).
  """

  use GBrainWeb.ConnCase, async: false

  alias GBrain.Accounts
  alias GBrain.Accounts.User
  alias GBrainWeb.Auth.OvertonOnly

  setup do
    prior = Application.get_env(:gbrain, :overton_gate_open?, false)
    # Tests below toggle this per-block. Restore on exit.
    on_exit(fn ->
      if prior == false,
        do: Application.delete_env(:gbrain, :overton_gate_open?),
        else: Application.put_env(:gbrain, :overton_gate_open?, prior)
    end)

    :ok
  end

  describe "overton?/1 predicate" do
    test "true for emails on @overton.xyz" do
      assert OvertonOnly.overton?(%User{email: "brad@overton.xyz"})
      assert OvertonOnly.overton?(%User{email: "jamison@overton.xyz"})
    end

    test "case-insensitive on the host" do
      assert OvertonOnly.overton?(%User{email: "Brad@OVERTON.xyz"})
      assert OvertonOnly.overton?(%User{email: "x@Overton.Xyz"})
    end

    test "false for other domains" do
      refute OvertonOnly.overton?(%User{email: "brad@example.com"})
      refute OvertonOnly.overton?(%User{email: "brad@gmail.com"})
    end

    test "false for subdomains — match must be exact" do
      refute OvertonOnly.overton?(%User{email: "x@dev.overton.xyz"})
      refute OvertonOnly.overton?(%User{email: "x@overton.xyz.attacker.com"})
    end

    test "false for nil / non-User inputs" do
      refute OvertonOnly.overton?(nil)
      refute OvertonOnly.overton?(%User{email: nil})
      refute OvertonOnly.overton?(%{email: "brad@overton.xyz"})
    end

    test "false for malformed emails (no @)" do
      refute OvertonOnly.overton?(%User{email: "not-an-email"})
    end
  end

  describe "call/2 (HTTP pipeline)" do
    test "Overton user → passes through, current_user assigned", %{conn: conn} do
      Application.put_env(:gbrain, :overton_gate_open?, false)
      user = Accounts.find_or_create_user_by_email!("brad@overton.xyz")

      out =
        conn
        |> Plug.Test.init_test_session(test_auth_session(user))
        |> OvertonOnly.call([])

      assert out.assigns[:current_user].id == user.id
    end

    test "non-Overton user → 404 (route does not advertise itself)", %{conn: conn} do
      Application.put_env(:gbrain, :overton_gate_open?, false)
      user = Accounts.find_or_create_user_by_email!("stranger@example.com")

      assert_raise Phoenix.Router.NoRouteError, fn ->
        conn
        |> Plug.Test.init_test_session(test_auth_session(user))
        |> OvertonOnly.call([])
      end
    end

    test "anonymous → 404", %{conn: conn} do
      Application.put_env(:gbrain, :overton_gate_open?, false)

      assert_raise Phoenix.Router.NoRouteError, fn ->
        conn
        |> Plug.Test.init_test_session(%{})
        |> OvertonOnly.call([])
      end
    end

    test "gate_open?: true → assigns current_user (or nil) and lets the request through",
         %{conn: conn} do
      # Dev / test env opens the gate so the brand workshop is usable
      # without needing a real @overton.xyz session.
      Application.put_env(:gbrain, :overton_gate_open?, true)

      out =
        conn
        |> Plug.Test.init_test_session(%{})
        |> OvertonOnly.call([])

      assert Map.get(out.assigns, :current_user) == nil
    end
  end

  describe "on_mount/4 (LiveView)" do
    test "Overton user → :cont with current_user assigned" do
      Application.put_env(:gbrain, :overton_gate_open?, false)
      user = Accounts.find_or_create_user_by_email!("brad@overton.xyz")
      socket = %Phoenix.LiveView.Socket{}

      assert {:cont, %Phoenix.LiveView.Socket{} = out} =
               OvertonOnly.on_mount(:require_overton, %{}, test_auth_session(user), socket)

      assert out.assigns.current_user.id == user.id
    end

    test "non-Overton user → :halt + redirect to /" do
      Application.put_env(:gbrain, :overton_gate_open?, false)
      user = Accounts.find_or_create_user_by_email!("stranger@example.com")
      socket = %Phoenix.LiveView.Socket{}

      assert {:halt, _out} =
               OvertonOnly.on_mount(:require_overton, %{}, test_auth_session(user), socket)
    end

    test "gate_open?: true → :cont regardless of email domain" do
      Application.put_env(:gbrain, :overton_gate_open?, true)
      socket = %Phoenix.LiveView.Socket{}

      assert {:cont, _} = OvertonOnly.on_mount(:require_overton, %{}, %{}, socket)
    end
  end
end
