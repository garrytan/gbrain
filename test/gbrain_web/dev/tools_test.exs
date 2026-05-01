defmodule GBrainWeb.Dev.ToolsTest do
  # async: false — `users/0` reads the live `Accounts.list_users/0`
  # state, which other tests insert into; isolating keeps them
  # from racing on the user count.
  use GBrain.DataCase, async: false

  alias GBrainWeb.Dev.Tools
  alias GBrainWeb.Dev.Tools.Tool

  describe "list/0" do
    test "exposes the root tools an agent + cmd+K both rely on" do
      keys = Tools.list() |> Enum.map(& &1.key)

      # Locking the catalog: humans, AI, and the LV all read this
      # same list. A change here is a UI/API change.
      assert keys == [
               :open_dev_console,
               :open_live_dashboard,
               :toggle_dev_toolbar,
               :switch_user,
               :switch_role,
               :sign_out
             ]
    end

    test "every tool has a label + a 0-arity run thunk" do
      for %Tool{label: l, run: r} <- Tools.list() do
        assert is_binary(l) and l != ""
        assert is_function(r, 0)
      end
    end
  end

  describe "filter/2" do
    test "narrows by case-insensitive substring match on label or hint" do
      tools = Tools.list()

      assert tools |> Tools.filter("dashboard") |> Enum.map(& &1.key) ==
               [:open_live_dashboard]

      # Hint match too — "session" is in the sign-out tool's hint.
      assert tools |> Tools.filter("/session") |> Enum.map(& &1.key) ==
               [:sign_out]
    end

    test "empty / whitespace query returns the full list" do
      tools = Tools.list()
      assert Tools.filter(tools, "") == tools
      assert Tools.filter(tools, "   ") == tools
    end

    test "no matches → empty list (not the full list, not a crash)" do
      assert Tools.filter(Tools.list(), "asldkfjasdlkfj") == []
    end
  end

  describe "users/0 — sub-picker for switching identity" do
    import GBrain.TestHelpers

    test "yields one tool per existing user" do
      a = user_fixture(email: "a@example.com")
      b = user_fixture(email: "b@example.com")

      keys =
        Tools.users()
        |> Enum.map(& &1.key)
        |> MapSet.new()

      assert MapSet.member?(keys, {:sign_in_as, a.id})
      assert MapSet.member?(keys, {:sign_in_as, b.id})
    end

    test "each user-tool's run/0 returns a :post to /dev/login with that email" do
      u = user_fixture(email: "switch@example.com")

      tool = Enum.find(Tools.users(), &(&1.key == {:sign_in_as, u.id}))
      assert {:post, "/dev/login", %{"email" => "switch@example.com"}} = tool.run.()
    end
  end

  describe "run/1 — direct dispatch by tool key (IEx + AI bridge)" do
    test "navigate tool returns {:navigate, url}" do
      assert {:navigate, "/dev"} = Tools.run(:open_dev_console)
      assert {:navigate, "/dev/dashboard"} = Tools.run(:open_live_dashboard)
    end

    test "post tool returns {:post, url, params}" do
      assert {:post, "/session", %{"_method" => "delete"}} = Tools.run(:sign_out)
    end

    test "sub tool returns {:sub, [%Tool{}]}" do
      _ = GBrain.TestHelpers.user_fixture()
      assert {:sub, items} = Tools.run(:switch_user)
      assert is_list(items)
      assert Enum.all?(items, &match?(%Tool{}, &1))
    end

    test "unknown key returns {:error, :not_found} (no crash)" do
      assert Tools.run(:does_not_exist) == {:error, :not_found}
    end
  end
end
