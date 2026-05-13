defmodule GBrainWeb do
  @moduledoc """
  The entrypoint for defining your web interface, such
  as controllers, components, channels, and so on.

  This can be used in your application as:

      use GBrainWeb, :controller
      use GBrainWeb, :html

  The definitions below will be executed for every controller,
  component, etc, so keep them short and clean, focused
  on imports, uses and aliases.

  Do NOT define functions inside the quoted expressions
  below. Instead, define additional modules and import
  those modules here.
  """

  # Boundary: web depends on the contexts, not on Infra. Any controller
  # or LiveView that reaches into `GBrain.Infra.*` directly triggers a
  # compile warning — flipped to an error in CI via `--warnings-as-errors`.
  # `Endpoint` and `Telemetry` are exported so `GBrain.Application` can
  # start them in its supervision tree.
  #
  # `Req` is in deps because the inference proxy + Stripe webhook
  # handlers drive their own HTTP. The MemoryProxy plug, which proxies
  # tenant traffic, does NOT — it routes through `Machines.http_*`
  # like every other tenant call.
  use Boundary, deps: [GBrain, Req], exports: [Endpoint, Telemetry]

  def static_paths, do: ~w(assets branding fonts images favicon.ico robots.txt)

  def router do
    quote do
      use Phoenix.Router, helpers: false

      # Import common connection and controller functions to use in pipelines
      import Plug.Conn
      import Phoenix.Controller
      import Phoenix.LiveView.Router
    end
  end

  def channel do
    quote do
      use Phoenix.Channel
    end
  end

  def controller do
    quote do
      use Phoenix.Controller, formats: [:html, :json]

      import Plug.Conn

      unquote(verified_routes())
    end
  end

  def live_view do
    quote do
      use Phoenix.LiveView

      unquote(html_helpers())
    end
  end

  def live_component do
    quote do
      use Phoenix.LiveComponent

      unquote(html_helpers())
    end
  end

  def html do
    quote do
      use Phoenix.Component

      # Import convenience functions from controllers
      import Phoenix.Controller,
        only: [get_csrf_token: 0, view_module: 1, view_template: 1]

      # Include general helpers for rendering HTML
      unquote(html_helpers())
    end
  end

  defp html_helpers do
    quote do
      # HTML escaping functionality
      import Phoenix.HTML
      # Core UI components
      import GBrainWeb.CoreComponents

      # Common modules used in templates
      alias Phoenix.LiveView.JS
      alias GBrainWeb.Layouts

      # Routes generation with the ~p sigil
      unquote(verified_routes())
    end
  end

  def verified_routes do
    quote do
      use Phoenix.VerifiedRoutes,
        endpoint: GBrainWeb.Endpoint,
        router: GBrainWeb.Router,
        statics: GBrainWeb.static_paths()
    end
  end

  @doc """
  When used, dispatch to the appropriate controller/live_view/etc.
  """
  defmacro __using__(which) when is_atom(which) do
    apply(__MODULE__, which, [])
  end
end
