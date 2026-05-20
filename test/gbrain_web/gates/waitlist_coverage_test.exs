defmodule GBrainWeb.Gates.WaitlistCoverageTest do
  @moduledoc """
  The structural property the waitlist gate is supposed to deliver:

      With `gates: [:waitlist]` active, every route that pipes through
      `:gated` halts unauthorized requests at the gate.

  The test walks `GBrainWeb.Router` at runtime, finds every route
  whose `pipe_through` includes `:gated`, and asserts:

    * Anonymous request → redirect to `/`
    * Signed-in unapproved → redirect to `/waitlist/status`

  When someone adds a new gated route to the router, this test runs
  it through the gate automatically. When someone removes `:gated`
  from a scope by accident, the corresponding routes flip to "not
  gated" and the safety net narrows — visible in the diff at PR
  review time.

  We don't try to test "approved user passes through" here because
  that requires a fully-fleshed user/org/brain fixture per route. The
  rest of the suite covers those happy paths; this test exists for
  one purpose: prove the gate is real.
  """

  use GBrainWeb.ConnCase, async: false

  alias GBrain.{Accounts, Waitlist}

  setup do
    prior = Application.get_env(:gbrain, :gates)
    Application.put_env(:gbrain, :gates, [:waitlist])

    on_exit(fn ->
      if prior == nil,
        do: Application.delete_env(:gbrain, :gates),
        else: Application.put_env(:gbrain, :gates, prior)
    end)

    :ok
  end

  describe "with gates: [:waitlist] active" do
    test "every route piped through :gated redirects an anonymous request to /", %{conn: conn} do
      for route <- gated_get_routes() do
        path = concretise_path(route.path)
        response = get(conn, path)

        assert redirected_to(response) == "/",
               "expected GET #{route.path} (resolved to #{path}) to redirect anon → \"/\", got #{describe(response)}"
      end
    end

    test "every gated route redirects a signed-in unapproved user to /waitlist/status",
         %{conn: conn} do
      user = unapproved_user_fixture()
      conn = log_in(conn, user)

      for route <- gated_get_routes() do
        path = concretise_path(route.path)
        response = get(conn, path)

        assert redirected_to(response) == "/waitlist/status",
               "expected GET #{route.path} (resolved to #{path}) to redirect unapproved user → \"/waitlist/status\", got #{describe(response)}"
      end
    end

    test "the test surface is non-empty" do
      # Sanity check: if gated_get_routes/0 starts returning [] because
      # someone removed :gated from every scope, the asserts above pass
      # vacuously. Catch that here.
      gated = gated_get_routes()

      assert length(gated) > 0,
             "no routes in the router pipe through :gated — the gate has no surface to protect"
    end
  end

  # ── helpers ───────────────────────────────────────────────────────

  defp gated_get_routes do
    GBrainWeb.Router.__routes__()
    |> Enum.filter(fn route ->
      route.verb == :get and gated?(route) and not has_unfillable_param?(route.path) and
        not terminus?(route.path)
    end)
  end

  # `/` is the waitlist gate's terminus — anonymous visitors land
  # there and see the chameleon waitlist landing. The gate passes
  # `/` through to avoid a redirect loop now that the marketing
  # scope is itself gated (for the `:closed` gate). Excluded from
  # the coverage walk because "every gated route redirects anon → /"
  # tautologically can't apply to `/` itself.
  defp terminus?("/"), do: true
  defp terminus?(_), do: false

  defp gated?(route) do
    info = Phoenix.Router.route_info(GBrainWeb.Router, "GET", route.path, "localhost")
    is_list(info[:pipe_through]) and :gated in info[:pipe_through]
  end

  # Returns true for path patterns we can't safely substitute test
  # values into (e.g., catch-all globs). For URL params like ":id"
  # we substitute a placeholder — the gate halts BEFORE the controller
  # ever sees it, so the actual value doesn't matter.
  defp has_unfillable_param?(path) do
    String.contains?(path, "*")
  end

  defp concretise_path(path) do
    path
    |> String.split("/")
    |> Enum.map(fn
      ":" <> _name -> "1"
      segment -> segment
    end)
    |> Enum.join("/")
  end

  defp unapproved_user_fixture do
    email = "unapproved-#{System.unique_integer([:positive])}@example.com"
    user = Accounts.find_or_create_user_by_email!(email)
    {:ok, _entry} = Waitlist.create_entry(user, source: :post_signin)
    user
  end

  defp log_in(conn, user) do
    conn
    |> Phoenix.ConnTest.init_test_session(%{})
    |> Plug.Conn.put_session(:user_id, user.id)
  end

  defp describe(conn) do
    "status=#{conn.status} location=#{inspect(get_redirect_location(conn))}"
  end

  defp get_redirect_location(conn) do
    Plug.Conn.get_resp_header(conn, "location") |> List.first()
  end
end
