defmodule GBrainWeb.Router do
  use GBrainWeb, :router

  pipeline :browser do
    plug :accepts, ["html"]
    plug :fetch_session
    plug :fetch_live_flash
    plug :put_root_layout, html: {GBrainWeb.Layouts, :root}
    plug :protect_from_forgery
    plug :put_secure_browser_headers
    plug GBrainWeb.Plugs.FetchCurrentUser
    plug GBrainWeb.Plugs.CurrentOrg
  end

  pipeline :api do
    plug :accepts, ["json"]
  end

  # Admin pipeline: 404s anyone whose email isn't in :gbrain,
  # :admin_emails. The 404 (vs 403) hides the section's existence
  # from non-admins entirely. See GBrainWeb.Admin.Auth.
  pipeline :require_admin do
    plug GBrainWeb.Admin.Auth
  end

  # ── Marketing site ─────────────────────────────────────────────
  # Public, anonymous-friendly. Lives at the root.

  scope "/", GBrainWeb.Marketing do
    pipe_through :browser

    get "/", HomeController, :index
    get "/home", HomeController, :home
    get "/abilities/:id", AbilityController, :show
    get "/branding", BrandingController, :show
    get "/privacy", PrivacyController, :show
  end

  # ── Auth + billing flows ───────────────────────────────────────
  # Cross-cutting flows that move users between marketing and
  # workspace. Stay at the root so URLs are stable for OAuth callbacks
  # and Stripe webhooks.

  scope "/", GBrainWeb.Auth do
    pipe_through :browser

    get "/auth/google", OAuthController, :google
    get "/auth/google/callback", OAuthController, :google_callback
    delete "/session", SessionController, :sign_out
  end

  scope "/", GBrainWeb.Billing do
    pipe_through :browser

    get "/checkout/brain", CheckoutController, :brain
    get "/checkout/abilities/:ability_id", CheckoutController, :ability
    get "/checkout/success", CheckoutController, :success
  end

  # ── Workspace (user's signed-in space) ────────────────────────
  # Everything a signed-in user sees. Namespaced under /workspace so
  # the URL bar makes the section obvious.

  scope "/workspace", GBrainWeb.Workspace do
    pipe_through :browser

    # Public join page — anonymous users land here from an org's invite
    # link, get bounced through Google OAuth, and return to request
    # membership. Sits *outside* the live_session because it must be
    # reachable signed-out.
    get "/join/:token", JoinController, :show
    post "/join/:token", JoinController, :create

    live_session :workspace,
      on_mount: [{GBrainWeb.LiveHelpers, :assign_current_user}] do
      live "/", HomeLive, :index
      live "/account", AccountLive, :show

      live "/account/identities/:id/confirmation",
           AccountIdentityConfirmationLive,
           :show

      live "/brains/:brain_id/chat", BrainChatLive, :show
      live "/brains/:brain_id/skills", BrainSkillsLive, :show
      live "/brains/:brain_id/notes", BrainNotesLive, :show
      live "/brains/:brain_id/settings", BrainSettingsLive, :show
      live "/brains/:brain_id/confirmation", BrainConfirmationLive, :show
      live "/orgs/:org_id", OrgDashboardLive, :show
      live "/orgs/:org_id/settings", OrgSettingsLive, :show
      live "/orgs/:org_id/confirmation", OrgConfirmationLive, :show
      live "/orgs/:org_id/members", OrgMembersLive, :index
      live "/orgs/:org_id/members/invite-links/new", InviteLinkNewLive, :new
      live "/orgs/:org_id/members/invite-links/:id/edit", InviteLinkEditLive, :edit

      live "/orgs/:org_id/members/:user_id/confirmation",
           OrgMemberConfirmationLive,
           :show
    end
  end

  # ── Admin (operator tools) ─────────────────────────────────────
  # Allow-list-gated operator surface. The pipeline 404s any user not
  # in :gbrain, :admin_emails — the section's existence isn't part
  # of the public surface. V1 surfaces a live activity tail per brain;
  # the data isn't persisted (PubSub-only via Brains.AdminBus).

  scope "/admin", GBrainWeb.Admin do
    pipe_through [:browser, :require_admin]

    live_session :admin,
      on_mount: [{GBrainWeb.Admin.Auth, :require_admin}] do
      live "/", BrainsLive, :index
      live "/brains", BrainsLive, :index
      live "/brains/:brain_id/activity", BrainActivityLive, :show
    end
  end

  # Dev console + LiveDashboard. Routes are mounted ONLY in dev — the
  # whole block is gated at compile time, so the URLs literally do not
  # exist in any other build. No runtime authz needed.
  if Application.compile_env(:gbrain, :dev_routes) do
    import Phoenix.LiveDashboard.Router

    scope "/dev", GBrainWeb do
      pipe_through :browser

      get "/", DevController, :index
      post "/login", DevController, :login
      post "/logout", DevController, :logout
      post "/set-role", DevController, :set_role
      post "/toolbar/toggle", DevController, :toggle_toolbar
      get "/docs/*path", DevController, :show_doc
      get "/users.json", DevController, :users_json
    end

    scope "/dev" do
      pipe_through :browser

      live_dashboard "/dashboard", metrics: GBrainWeb.Telemetry
    end
  end
end
