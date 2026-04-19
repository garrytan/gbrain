defmodule GStackWeb.Router do
  use GStackWeb, :router

  pipeline :browser do
    plug :accepts, ["html"]
    plug :fetch_session
    plug :fetch_live_flash
    plug :put_root_layout, html: {GStackWeb.Layouts, :root}
    plug :protect_from_forgery
    plug :put_secure_browser_headers
    plug GStackWeb.Plugs.CurrentTenant
  end

  pipeline :api do
    plug :accepts, ["json"]
  end

  scope "/", GStackWeb do
    pipe_through :browser

    # Content / SEO pages — plain controllers, no LiveView.
    get "/", HomeController, :index
    get "/abilities/:id", AbilityController, :show
    post "/abilities/:id/install", AbilityController, :install
    get "/privacy", PrivacyController, :show

    # OAuth flows — initiate + callback for each provider.
    get "/auth/google", OAuthController, :google
    get "/auth/google/callback", OAuthController, :google_callback

    # Stripe Checkout — create session + success page.
    post "/checkout", CheckoutController, :create
    get "/checkout/success", CheckoutController, :success

    # Session-mutating actions.
    post "/begin", BrainController, :begin
    delete "/session", BrainController, :sign_out

    # Stateful pages — LiveView for anything with interactive state.
    live_session :app,
      on_mount: [{GStackWeb.LiveHelpers, :assign_current_tenant}] do
      live "/abilities/:slug/setup", SetupLive, :show
      live "/account", AccountLive, :show
      live "/brain", BrainLive, :show
      live "/brain/:slug", BrainLive, :show
      live "/channels/:id", ChannelLive, :show
    end
  end

  scope "/admin", GStackWeb do
    pipe_through :browser

    live "/fleet", AdminTenantsLive, :index
  end

  # Tenant-facing API — called from inside tenant containers.
  # Bearer auth against tenants.mcp_token_encrypted.
  scope "/api/tenants/:slug", GStackWeb.API do
    pipe_through [:api, GStackWeb.Plugs.TenantBearerAuth]

    get "/google/access-token", TenantTokenController, :show
    get "/google/accounts", TenantTokenController, :accounts
  end

  # Enable LiveDashboard in development
  if Application.compile_env(:gstack, :dev_routes) do
    import Phoenix.LiveDashboard.Router

    scope "/dev" do
      pipe_through :browser

      live_dashboard "/dashboard", metrics: GStackWeb.Telemetry
    end
  end
end
