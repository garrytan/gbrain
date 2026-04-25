defmodule GStackWeb.Router do
  use GStackWeb, :router

  pipeline :browser do
    plug :accepts, ["html"]
    plug :fetch_session
    plug :fetch_live_flash
    plug :put_root_layout, html: {GStackWeb.Layouts, :root}
    plug :protect_from_forgery
    plug :put_secure_browser_headers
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

    # Sign out (sign-in is via OAuth).
    delete "/session", SessionController, :sign_out

    # Stripe Checkout — create session + success page.
    post "/checkout", CheckoutController, :create
    get "/checkout/success", CheckoutController, :success

    # Stateful pages — LiveView for anything with interactive state.
    live_session :app,
      on_mount: [{GStackWeb.LiveHelpers, :assign_current_user}] do
      live "/abilities/:slug/setup", SetupLive, :show
      live "/account", AccountLive, :show

      # Org-scoped flows. (No /orgs/new — orgs are auto-created on first
      # sign-in. If a user ends up org-less they hit / and one is created
      # for them on the spot.)
      live "/orgs/:org_slug", OrgDashboardLive, :show
      live "/orgs/:org_slug/members", OrgMembersLive, :index
      live "/orgs/:org_slug/brains/new", BrainNewLive, :new
    end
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
