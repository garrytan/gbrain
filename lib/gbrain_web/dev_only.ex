defmodule GBrainWeb.DevOnly do
  @moduledoc """
  Runtime tripwire for dev-only code paths. Belt-and-suspenders on
  top of the compile-time `:dev_routes` gate.

  ## The two layers

    1. **Compile-time** — `if Application.compile_env(:gbrain, :dev_routes)`
       in the router and `Layouts.dev_routes?/0` keep the dev routes
       from being registered and the dev components from rendering in
       any non-dev build. This is the load-bearing gate.

    2. **Runtime** (this module) — every dev-only entry point calls
       `ensure!/0` as its first line. If a build somehow made it to
       prod with `:dev_routes` set true, OR if someone calls a dev
       function directly (test, meta-programming, plug pipeline bug),
       we crash the request loudly with a recognizable exception
       instead of quietly serving the dev surface.

  ## How to use

      defmodule GBrainWeb.MyDevController do
        def index(conn, _params) do
          GBrainWeb.DevOnly.ensure!()
          # …
        end
      end

      def my_dev_component(assigns) do
        GBrainWeb.DevOnly.ensure!()
        ~H\"\"\"
        …
        \"\"\"
      end

  Returns `:ok` when the gate is open. Raises
  `GBrainWeb.DevOnly.ProductionLeakError` otherwise — distinctive
  name so prod log searches catch it instantly.
  """

  defmodule ProductionLeakError do
    @moduledoc """
    Raised when a dev-only code path executes in a build where
    `:dev_routes` is not enabled. Treat any occurrence as P0 — the
    compile-time gate has been bypassed somehow.
    """
    defexception [:message]
  end

  @doc """
  Crash the current request with a loud, searchable error if
  `:dev_routes` is not enabled. Returns `:ok` otherwise.
  """
  @spec ensure!() :: :ok
  def ensure! do
    if dev_routes?() do
      :ok
    else
      raise ProductionLeakError,
        message: """

        🚨🚨🚨  PRODUCTION LEAK: dev-only code path executed!  🚨🚨🚨

          A function under GBrainWeb.Dev* / Layouts.dev_* ran in a
          build where :dev_routes is FALSE. The compile-time gate that
          keeps these routes/components out of staging+prod has been
          bypassed.

          Treat as P0:

            1. Pull this build from rotation immediately.
            2. Audit recent changes to:
                - lib/gbrain_web/router.ex (the dev_routes scope guard)
                - config/{dev,test,runtime}.exs (the dev_routes flag)
                - lib/gbrain_web/components/layouts.ex (dev_routes?/0)
            3. Search logs for ProductionLeakError; every hit is one
               attempted dev-surface load against this build.

          Crashing the request now so this can never serve a dev
          surface to a real user.
        """
    end
  end

  @doc """
  Plain boolean: `true` only when the running app is actually in
  dev mode. Mirrors `GBrainWeb.Layouts.dev_routes?/0` but reads at
  runtime so a misconfigured release can't quietly inherit a
  baked-in `true`.
  """
  @spec dev_routes?() :: boolean()
  def dev_routes?, do: Application.get_env(:gbrain, :dev_routes, false) == true
end
