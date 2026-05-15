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

  # NOTE: no scope currently routes through `:api`. If/when we add a
  # JSON API that handles user data, decide explicitly whether it
  # belongs behind `:gated` (almost always yes for anything tied to a
  # user/org). The waitlist gate's coverage shouldn't end at HTML.
  pipeline :api do
    plug :accepts, ["json"]
  end

  # Gated pipeline: scopes pipe through this when they need protection
  # from active gates (e.g., the waitlist gate pre-launch). Public
  # scopes (marketing landing, /branding, /trust/*, OAuth, webhooks)
  # don't include this — gates never see them. See
  # GBrainWeb.Plugs.Gates and `docs/plans/waitlist.md`.
  pipeline :gated do
    plug GBrainWeb.Plugs.Gates
  end

  # Per-IP rate limit for the public surface that survives when the
  # waitlist gate is up — `/`, `/home`, `/branding`, `/trust*`,
  # `/privacy` (301), `/waitlist/status`, `/workspace/join/:token`.
  # 60 req/min per IP is well above any human's pace and well below
  # scrape/probe cadence.
  pipeline :public_throttle do
    plug GBrainWeb.Plugs.RateLimit, bucket: :public, limit: 60, window: 60
  end

  # Tighter limit on the OAuth flow — a real user signs in once or
  # twice per session; brute attempts get capped fast.
  pipeline :auth_throttle do
    plug GBrainWeb.Plugs.RateLimit, bucket: :auth, limit: 15, window: 60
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
    pipe_through [:browser, :public_throttle]

    get "/", HomeController, :index
    get "/home", HomeController, :home
    get "/branding", BrandingController, :show
    get "/trust", TrustController, :index
    get "/trust/:slug", TrustController, :show
    # /privacy → 301 to /trust/privacy (existing inbound links + SEO)
    get "/privacy", PrivacyController, :show
    get "/waitlist/status", WaitlistController, :status

    # Customer-facing documentation. Backed by Sitepress sites under
    # `priv/content/docs/<section>/`. The `*path` segment captures
    # both rendered HTML (`/docs/brain/setup`) and raw markdown
    # (`/docs/brain/setup.md`) lookups; the controller dispatches.
    get "/docs/:section", DocsController, :section
    get "/docs/:section/*path", DocsController, :show

    # Blog. `GBrain.Articles` Sitepress site under `priv/content/articles/`.
    # `/articles.rss` is matched before `/articles/:slug` so the literal
    # route wins over the path-segment capture.
    get "/articles", ArticlesController, :index
    get "/articles.rss", ArticlesController, :rss
    get "/articles/:slug", ArticlesController, :show
  end

  # Marketing pages we don't want adversaries / press seeing
  # pre-launch. The gated pipeline returns the gate's response
  # (redirect to "/" or "/waitlist/status") for non-approved users
  # when a gate is active; otherwise this is identical to the public
  # scope above.
  scope "/", GBrainWeb.Marketing do
    pipe_through [:browser, :gated]

    get "/abilities/:id", AbilityController, :show
  end

  # ── Auth + billing flows ───────────────────────────────────────
  # Cross-cutting flows that move users between marketing and
  # workspace. Stay at the root so URLs are stable for OAuth callbacks
  # and Stripe webhooks.

  scope "/", GBrainWeb.Auth do
    pipe_through [:browser, :auth_throttle]

    get "/sign-in", SignInController, :show

    get "/welcome", WelcomeController, :show
    post "/welcome", WelcomeController, :update

    get "/auth/google", OAuthController, :google
    get "/auth/google/callback", OAuthController, :google_callback

    post "/auth/email", EmailController, :request
    get "/auth/email/sent", EmailController, :sent
    get "/auth/email/claim/:token", EmailController, :claim
    post "/auth/email/claim/:token", EmailController, :confirm
    get "/auth/email/invalid", EmailController, :invalid
    get "/auth/email/wrong-browser", EmailController, :wrong_browser

    delete "/session", SessionController, :sign_out
  end

  scope "/", GBrainWeb.Billing do
    pipe_through :browser

    get "/checkout/harness", CheckoutController, :harness
    get "/checkout/brain", CheckoutController, :brain
    get "/checkout/abilities/:ability_id", CheckoutController, :ability
    get "/checkout/success", CheckoutController, :success
    get "/checkout/brain/success", CheckoutController, :brain_success
  end

  # ── Workspace (user's signed-in space) ────────────────────────
  # Everything a signed-in user sees. Namespaced under /workspace so
  # the URL bar makes the section obvious.

  # Public join routes — anonymous users land here from an org's invite
  # link, get kicked to Google OAuth, and return to request membership.
  # Lives OUTSIDE :gated so the invite-link flow works pre-launch
  # (anon visitors hitting an invite would otherwise be bounced to "/"
  # by the waitlist gate). Successful join lands them in
  # /workspace/orgs/:org_id which IS gated — unapproved users still
  # bounce to /waitlist/status from there.
  scope "/workspace", GBrainWeb.Workspace do
    pipe_through [:browser, :public_throttle]

    get "/join/:token", JoinController, :show
    post "/join/:token", JoinController, :create
  end

  scope "/workspace", GBrainWeb.Workspace do
    pipe_through [:browser, :gated]

    live_session :workspace,
      on_mount: [
        {GBrainWeb.LiveHelpers, :assign_current_user},
        {GBrainWeb.Workspace.WaitlistMount, :enforce_waitlist}
      ] do
      live "/", HomeLive, :index
      live "/account", AccountLive, :show

      live "/account/identities/:id/confirmation",
           AccountIdentityConfirmationLive,
           :show

      live "/harnesses/:harness_id/chat", HarnessChatLive, :show
      live "/harnesses/:harness_id/notes", HarnessNotesLive, :show
      live "/harnesses/:harness_id/notes/*path", HarnessNotesLive, :show

      live "/brains", MemoryLive, :index
      live "/brains/:memory_id", MemoryLatelyLive, :show
      live "/brains/:memory_id/records", MemoryNotesLive, :show
      live "/brains/:memory_id/records/*slug", MemoryNotesLive, :show
      live "/brains/:memory_id/people", MemoryPeopleLive, :show
      live "/brains/:memory_id/people/:slug", MemoryPersonLive, :show
      live "/brains/:memory_id/timeline", MemoryTimelineLive, :show
      live "/brains/:memory_id/search", MemorySearchLive, :show
      live "/brains/:memory_id/access", MemoryConnectionsLive, :show
      live "/brains/:memory_id/settings", MemorySettingsLive, :show
      live "/brains/:memory_id/confirmation", MemoryConfirmationLive, :show
      live "/harnesses/:harness_id/schedule", HarnessScheduleLive, :show
      live "/harnesses/:harness_id/settings", HarnessSettingsLive, :show
      live "/harnesses/:harness_id/confirmation", HarnessConfirmationLive, :show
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

  # ── External MCP proxy ─────────────────────────────────────────
  # Public surface — third-party agents (Claude Desktop, ChatGPT, a
  # customer's own claw) hit /brains/:id/mcp with a bearer token *we*
  # issued. The plug handles auth, exchange, and forwarding to the
  # tenant's hosted gbrain. JSON-only; no session/CSRF/Live machinery.
  scope "/brains", GBrainWeb do
    pipe_through :api

    post "/:memory_id/mcp", MemoryProxyController, :mcp

    # Legacy SSE transport — older MCP clients (openclaw's stock SDK,
    # anything pinned to @modelcontextprotocol/sdk's SSEClientTransport)
    # open an SSE stream on /sse, then POST JSONRPC frames to /messages
    # with a sessionId issued by the stream's initial endpoint event.
    # We pass both halves through to the tenant's gbrain instance,
    # rewriting the endpoint URL so the client posts back here, not
    # upstream.
    get "/:memory_id/sse", MemoryProxyController, :sse
    post "/:memory_id/messages", MemoryProxyController, :messages
  end

  # ── Inference proxy ────────────────────────────────────────────
  # Mothership-mediated LLM calls. Tenant runtimes (brain, harness)
  # configure their SDKs with `*_BASE_URL` pointing here and present a
  # per-consumer inference token as the SDK's "api key". We swap in
  # the real provider key (held only on the mothership), forward, and
  # record token usage. Caps + shutoff enforced before forwarding.
  scope "/inference", GBrainWeb do
    pipe_through :api

    # SDKs split on whether they include `/v1` in the configured base URL
    # or append it themselves. @ai-sdk/openai appends `/embeddings` to
    # whatever baseURL it's given; @anthropic-ai/sdk likewise appends
    # `/messages`. Default Anthropic/OpenAI URLs both end in `/v1` (e.g.
    # `https://api.openai.com/v1`), so a tenant configured with
    # `OPENAI_BASE_URL=…/inference/openai` (no `/v1`) hits `…/embeddings`
    # — which used to 404 because we only matched the `/v1/embeddings`
    # path. Match both shapes so neither convention breaks: the
    # /v1-prefixed routes match SDKs that include /v1 in baseURL; the
    # bare routes match SDKs that don't.
    post "/anthropic/v1/messages", InferenceController, :anthropic_messages
    post "/anthropic/messages", InferenceController, :anthropic_messages
    post "/openai/v1/embeddings", InferenceController, :openai_embeddings
    post "/openai/embeddings", InferenceController, :openai_embeddings
  end

  # ── Admin (operator tools) ─────────────────────────────────────
  # Allow-list-gated operator surface. The pipeline 404s any user not
  # in :gbrain, :admin_emails — the section's existence isn't part
  # of the public surface. V1 surfaces a live activity tail per brain;
  # the data isn't persisted (PubSub-only via Harnesses.AdminBus).

  scope "/admin", GBrainWeb.Admin do
    pipe_through [:browser, :require_admin]

    live_session :admin,
      on_mount: [{GBrainWeb.Admin.Auth, :require_admin}] do
      live "/", HarnessesLive, :index
      live "/harnesses", HarnessesLive, :index
      live "/harnesses/:harness_id/activity", HarnessActivityLive, :show
      live "/harnesses/:harness_id/skills", HarnessSkillsLive, :show
      live "/fleet", FleetLive, :show
      live "/waitlist", WaitlistLive, :index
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

      # Articles editor. Reads + writes priv/content/articles/*.md.
      # `new` is matched before `:slug` so the literal segment wins.
      get "/articles", Dev.ArticlesController, :index
      get "/articles/new", Dev.ArticlesController, :new
      post "/articles", Dev.ArticlesController, :create
      get "/articles/:slug/edit", Dev.ArticlesController, :edit
      patch "/articles/:slug", Dev.ArticlesController, :update
      put "/articles/:slug", Dev.ArticlesController, :update
    end

    scope "/dev" do
      pipe_through :browser

      live_dashboard "/dashboard", metrics: GBrainWeb.Telemetry
      forward "/mailbox", GBrainWeb.Plugs.DevMailbox
    end
  end
end
