defmodule GBrainWeb.DevCmdKLiveTest do
  # async: false — flips the global :dev_routes app env to satisfy
  # DevOnly.ensure!/0, which is shared global state.
  use GBrainWeb.ConnCase, async: false

  import Phoenix.LiveViewTest

  alias GBrainWeb.Dev.Tools

  setup do
    original = Application.get_env(:gbrain, :dev_routes)
    Application.put_env(:gbrain, :dev_routes, true)

    on_exit(fn ->
      if original == nil,
        do: Application.delete_env(:gbrain, :dev_routes),
        else: Application.put_env(:gbrain, :dev_routes, original)
    end)

    :ok
  end

  defp open(conn) do
    {:ok, view, _html} = live_isolated(conn, GBrainWeb.DevCmdKLive)
    view
  end

  # Move the keyboard cursor to a tool by key, regardless of where it
  # sits in the catalog. Keeps tests stable as we add/remove root tools.
  defp arrow_to(view, key) do
    idx = Tools.list() |> Enum.find_index(&(&1.key == key))
    for _ <- 1..idx, do: render_hook(view, "nav", %{"dir" => "down"})
    view
  end

  describe "mount/3" do
    test "lists all root tools and starts at active=0", %{conn: conn} do
      view = open(conn)
      html = render(view)

      assert html =~ "Open dev console"
      assert html =~ "Open LiveDashboard"
      assert html =~ "Switch user…"
      assert html =~ "Sign out"
      # First item is highlighted (the keyboard "active" cursor).
      assert html =~ ~s|aria-selected="true"|
    end

    test "raises ProductionLeakError when :dev_routes is false", %{conn: conn} do
      Application.put_env(:gbrain, :dev_routes, false)

      assert_raise GBrainWeb.DevOnly.ProductionLeakError, fn ->
        live_isolated(conn, GBrainWeb.DevCmdKLive)
      end
    end
  end

  describe "filter event" do
    test "narrows the visible tool list to substring matches", %{conn: conn} do
      view = open(conn)

      html = render_hook(view, "filter", %{"value" => "dashboard"})

      assert html =~ "Open LiveDashboard"
      refute html =~ "Open dev console"
      refute html =~ "Sign out"
    end

    test "empty query restores the full list", %{conn: conn} do
      view = open(conn)

      _ = render_hook(view, "filter", %{"value" => "xyz"})
      assert render(view) =~ "No matches."

      html = render_hook(view, "filter", %{"value" => ""})
      assert html =~ "Open dev console"
      assert html =~ "Sign out"
    end
  end

  describe "nav event (arrow keys via the JS hook)" do
    test "down moves :active to next item, clamped at last", %{conn: conn} do
      view = open(conn)
      n = length(Tools.list())

      # Walk past the end: should clamp at n - 1.
      for _ <- 1..(n + 5), do: render_hook(view, "nav", %{"dir" => "down"})

      # The last tool's row should be the active one.
      last_label = List.last(Tools.list()).label
      html = render(view)

      assert Regex.match?(
               ~r|aria-selected="true"[^>]*>.*?#{Regex.escape(last_label)}|s,
               html
             )
    end

    test "up moves :active backward, clamped at 0", %{conn: conn} do
      view = open(conn)

      render_hook(view, "nav", %{"dir" => "down"})
      render_hook(view, "nav", %{"dir" => "down"})

      for _ <- 1..10, do: render_hook(view, "nav", %{"dir" => "up"})

      first_label = hd(Tools.list()).label
      html = render(view)

      assert Regex.match?(
               ~r|aria-selected="true"[^>]*>.*?#{Regex.escape(first_label)}|s,
               html
             )
    end
  end

  describe "select event (Enter)" do
    test "running a :navigate tool redirects via the LV", %{conn: conn} do
      view = open(conn)
      # First tool is "Open dev console" → :navigate /dev.
      assert {:error, {:redirect, %{to: "/dev"}}} = render_hook(view, "select", %{})
    end

    test "running a :sub tool swaps the catalog without redirecting", %{conn: conn} do
      view = open(conn) |> arrow_to(:switch_user)

      html = render_hook(view, "select", %{})

      # Sub-picker active: hint label flips to "esc · back".
      assert html =~ "esc · back"
      # Top-level tools should no longer be in the list.
      refute html =~ "Open dev console"
    end

    test "running a :post tool pushes a cmdk:post event", %{conn: conn} do
      view = open(conn)
      # Sign out is the last root tool.
      n = length(Tools.list())
      for _ <- 1..(n - 1), do: render_hook(view, "nav", %{"dir" => "down"})

      assert render_hook(view, "select", %{}) =~ "Sign out"
      # The dispatcher emits a :push_event with "cmdk:post". We can't
      # capture push_event from render_hook directly, but we can verify
      # the LV didn't redirect or crash — and that the active tool was
      # the sign-out tool. The form-POST itself is JS-side, covered
      # by the hook's manual + browser test.
    end
  end

  describe "back event (Escape)" do
    test "at root, asks the client to close (cmdk:close)", %{conn: conn} do
      view = open(conn)
      # Doesn't redirect, doesn't change scope. We verify it didn't
      # crash and the list is still the root catalog.
      html = render_hook(view, "back", %{})
      assert html =~ "Open dev console"
    end

    test "at sub, returns to the root catalog", %{conn: conn} do
      view = open(conn) |> arrow_to(:switch_user)

      # Enter the user-switch sub-picker.
      render_hook(view, "select", %{})
      refute render(view) =~ "Open dev console"

      # Esc → back to root.
      html = render_hook(view, "back", %{})
      assert html =~ "Open dev console"
      assert html =~ "Sign out"
      refute html =~ "esc · back"
    end
  end

  describe "run event (mouse click on an item)" do
    test "runs the tool at the given index, regardless of :active", %{conn: conn} do
      view = open(conn)
      # Click index 1 (LiveDashboard) without arrowing.
      assert {:error, {:redirect, %{to: "/dev/dashboard"}}} =
               render_hook(view, "run", %{"i" => "1"})
    end
  end

  describe "opened event (palette summoned)" do
    test "resets to root scope and clears any sub-picker state", %{conn: conn} do
      view = open(conn) |> arrow_to(:switch_user)

      # Drop into the user-switch sub-picker.
      render_hook(view, "select", %{})
      refute render(view) =~ "Open dev console"

      # Re-summoning resets.
      html = render_hook(view, "opened", %{})
      assert html =~ "Open dev console"
      refute html =~ "esc · back"
    end
  end
end
