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
  # GBrainWeb.Plugs.Gates.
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

  # Per-token throttle for the inference proxy. Spend gates inside
  # `InferenceProxy` (allowance + shutoff) cap $$$; this caps requests
  # per second so a hostile tenant can't burn upstream quota + DB
  # writes before the allowance kicks in. 300/min ≈ 5/s sustained,
  # well above legitimate chat or batch use but tight enough to make
  # hammering visible at the door. See
  # `GBrainWeb.Plugs.InferenceRateLimit` for the keying rationale.
  pipeline :inference_throttle do
    plug GBrainWeb.Plugs.InferenceRateLimit, limit: 300, window: 60
  end

  # Admin pipeline: 404s anyone whose email isn't in :gbrain,
  # :admin_emails. The 404 (vs 403) hides the section's existence
  # from non-admins entirely. See GBrainWeb.Ministry.Auth.
  pipeline :require_admin do
    plug GBrainWeb.Ministry.Auth
  end

  # Overton-only pipeline: 404s anyone whose email isn't on the
  # overton.xyz domain. Lets the team use Overton-internal surfaces
  # (currently the brand workshop) in any environment without
  # exposing them publicly. See GBrainWeb.Auth.OvertonOnly.
  pipeline :require_overton do
    plug GBrainWeb.Auth.OvertonOnly
  end

  # ── Marketing site ─────────────────────────────────────────────
  # Public on open targets; walled by the `:closed` gate on staging.
  # The `:gated` pipeline is a no-op when no gates are active (prod),
  # the closed-gate wall (staging) when it is. See
  # `GBrainWeb.Gates.Closed` for the token-punch bypass.

  scope "/", GBrainWeb.Marketing do
    pipe_through [:browser, :public_throttle, :gated]

    get "/", HomeController, :index
    get "/home", HomeController, :home
    get "/abilities/:id", AbilityController, :show
    get "/branding", BrandingController, :show
    get "/install", InstallController, :show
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

    get "/closed", ClosedController, :show
    get "/maintenance", MaintenanceController, :show

    delete "/session", SessionController, :sign_out
  end

  # Staging-only single-use identity-assumption. Runtime-gated to
  # non-production via `:assume_routes_enabled` (set in
  # config/runtime.exs based on target). Even if the route were
  # reachable on production, tokens wouldn't verify cross-target —
  # they're signed with the endpoint's secret_key_base.
  # See `GBrain.Accounts.AssumeToken`.
  scope "/dev", GBrainWeb.Dev do
    pipe_through :browser

    get "/assume/:token/visit/*path", AssumeController, :visit
  end

  # Gate-punch endpoint. Outside `:gated` so the punch page is
  # reachable when the closed wall is up — otherwise it'd be itself
  # walled. Throttled like other auth surfaces.
  scope "/gate", GBrainWeb.Gates do
    pipe_through [:browser, :auth_throttle]

    get "/punch", PunchController, :show
    post "/punch", PunchController, :submit
  end

  # Per-person comp / trial redemption links. Tokens are 32 bytes of
  # crypto.strong_rand_bytes so guessing isn't viable; single-use
  # enforced in `Promos.mark_redeemed/2`. Two-step claim (GET
  # interstitial + POST redeem) so email scanners that auto-follow
  # URLs can't accidentally burn a single-use token. Sits in the
  # auth-throttle pipeline because the path bounces through /sign-in
  # for anonymous visitors.
  scope "/", GBrainWeb.Promo do
    pipe_through [:browser, :auth_throttle]

    get "/gratis/:token", PromoController, :show
    post "/gratis/:token", PromoController, :confirm
  end

  # Throttled — each /checkout/* request calls Stripe's API, which has
  # its own rate limits we don't want to burn through. /billing/portal
  # also hits Stripe. 60 req/min/IP is far above any human's pace.
  scope "/", GBrainWeb.Billing do
    pipe_through [:browser, :public_throttle]

    get "/checkout/harness", CheckoutController, :harness
    get "/checkout/harness/:plan_id", CheckoutController, :harness_start
    get "/checkout/success", CheckoutController, :success
    post "/checkout/credit-pack", CheckoutController, :credit_pack
    get "/billing/portal", PortalController, :show
  end

  # Stripe webhook endpoint. Uses the :api pipeline (no session/CSRF —
  # Stripe doesn't carry our session, and the Stripe-Signature header
  # provides authentication via HMAC-SHA256 over the raw body). Raw
  # body capture for signature verification is wired through
  # `GBrainWeb.CacheBodyReader` (allowlists `/billing/webhooks/*`).
  scope "/billing/webhooks", GBrainWeb.Billing do
    pipe_through [:api]

    post "/stripe", WebhookController, :stripe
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

  # Legacy + non-live chat actions (create new chat, delete existing).
  # POST/DELETE on a LiveView route requires a controller, and the
  # legacy `/chat` URL is kept around as a 301 to the default chat so
  # bookmarks resolve.
  scope "/workspace", GBrainWeb.Workspace do
    pipe_through [:browser, :gated]

    # Org switcher — sets :active_org_id in the session. Switches
    # which workspace (org) the current user is looking at.
    post "/switch", OrgSwitchController, :create

    get "/harnesses/:harness_id/chat", HarnessChatController, :legacy_redirect
    get "/harnesses/:harness_id/chats/new", HarnessChatController, :create
    post "/harnesses/:harness_id/chats", HarnessChatController, :create
    delete "/harnesses/:harness_id/chats/:chat_id", HarnessChatController, :delete

    # Account-switcher endpoints. Lives outside the LiveView session
    # block: switching the active user has to mutate the cookie (which
    # an LV can't do mid-session), and signing out individual session
    # rows is a state mutation that wants a real request/response cycle.
    post "/account/switch", SwitchController, :create

    get "/account/sessions/sign-out-everywhere/confirmation",
        SessionsController,
        :confirm_sign_out_everywhere

    post "/account/sessions/sign-out-everywhere",
         SessionsController,
         :sign_out_everywhere

    delete "/account/sessions/:id", SessionsController, :delete
  end

  scope "/workspace", GBrainWeb.Workspace do
    pipe_through [:browser, :gated]

    live_session :workspace,
      on_mount: [
        {GBrainWeb.LiveHelpers, :assign_current_user},
        {GBrainWeb.Workspace.WaitlistMount, :enforce_waitlist},
        {GBrainWeb.Workspace.CustomerKeyGateMount, :enforce_customer_key_gate}
      ] do
      live "/", HomeLive, :index
      live "/account", AccountLive, :show
      live "/account/profile", AccountProfileLive, :show
      live "/account/api-key", AccountApiKeyLive, :show

      live "/account/identities/:id/confirmation",
           AccountIdentityConfirmationLive,
           :show

      live "/harnesses/:harness_id/setup-key", HarnessSetupKeyLive, :show

      live "/harnesses/:harness_id/chats", HarnessChatLive, :show
      live "/harnesses/:harness_id/chats/:chat_id", HarnessChatLive, :show

      live "/harnesses/:harness_id/chats/:chat_id/confirmation",
           HarnessChatConfirmationLive,
           :show

      live "/harnesses/:harness_id/lately", HarnessLatelyLive, :show
      live "/harnesses/:harness_id/people", HarnessPeopleLive, :show
      live "/harnesses/:harness_id/people/:slug", HarnessPersonLive, :show
      live "/harnesses/:harness_id/records", HarnessRecordsLive, :show
      live "/harnesses/:harness_id/records/*slug", HarnessRecordsLive, :show
      live "/harnesses/:harness_id/timeline", HarnessTimelineLive, :show
      live "/harnesses/:harness_id/search", HarnessSearchLive, :show
      live "/harnesses/:harness_id/schedule", HarnessScheduleLive, :show
      live "/harnesses/:harness_id/skills", HarnessSkillsLive, :show
      live "/harnesses/:harness_id/settings", HarnessSettingsLive, :show
      live "/harnesses/:harness_id/confirmation", HarnessConfirmationLive, :show
      live "/orgs/:org_id", OrgDashboardLive, :show
      live "/orgs/:org_id/settings", OrgSettingsLive, :show
      live "/orgs/:org_id/settings/rename", OrgRenameLive, :show
      live "/orgs/:org_id/settings/brains", OrgBrainsLive, :show
      live "/orgs/:org_id/billing", OrgBillingLive, :show
      live "/orgs/:org_id/billing/auto-recharge", OrgAutoRechargeLive, :show
      live "/orgs/:org_id/confirmation", OrgConfirmationLive, :show
      live "/orgs/:org_id/members", OrgMembersLive, :index
      live "/orgs/:org_id/members/invite-links/new", InviteLinkNewLive, :new
      live "/orgs/:org_id/members/invite-links/:id/edit", InviteLinkEditLive, :edit

      live "/orgs/:org_id/members/:user_id/confirmation",
           OrgMemberConfirmationLive,
           :show
    end
  end

  # ── Inference proxy ────────────────────────────────────────────
  # Mothership-mediated LLM calls. Tenant runtimes (brain, harness)
  # configure their SDKs with `*_BASE_URL` pointing here and present a
  # per-consumer inference token as the SDK's "api key". We swap in
  # the real provider key (held only on the mothership), forward, and
  # record token usage. Caps + shutoff enforced before forwarding.
  scope "/inference", GBrainWeb do
    pipe_through [:api, :inference_throttle]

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

  # ── Ministry (operator tools) ─────────────────────────────────────
  # Allow-list-gated operator surface. The pipeline 404s any user not
  # in :gbrain, :admin_emails — the section's existence isn't part
  # of the public surface. V1 surfaces a live activity tail per brain;
  # the data isn't persisted (PubSub-only via Harnesses.AdminBus).

  scope "/ministry", GBrainWeb.Ministry do
    pipe_through [:browser, :require_admin]

    live_session :ministry,
      on_mount: [{GBrainWeb.Ministry.Auth, :require_admin}] do
      live "/", IndexLive, :index
      live "/customers", CustomersLive, :index
      live "/harnesses", HarnessesLive, :index
      live "/harnesses/:harness_id/activity", HarnessActivityLive, :show
      live "/harnesses/:harness_id/skills", HarnessSkillsLive, :show
      live "/inference", InferenceLive, :index
      live "/orgs/:org_id/billing", OrgBillingLive, :show
      # Machines is a section: cockpit + sub-pages share
      # /ministry/machines/* so the URL reflects the nav grouping and
      # the operator can bookmark the section root. The data shown
      # comes from `GBrain.Fleet` (fleet-wide queries across the
      # machines table) — context name stays `Fleet` because it
      # describes the cross-machine query layer; the web surface
      # matches what readers see in the schema (`Machine`).
      live "/machines", MachinesLive, :show
      live "/machines/inventory", InventoryLive, :index
      live "/machines/drift", DriftLive, :index
      live "/waitlist", WaitlistLive, :index
      live "/gratis", PromoInvitesLive, :index
      live "/gratis/new", PromoInviteNewLive, :new
      live "/gratis/:id", PromoInviteShowLive, :show
      live "/system", SystemLive, :index
    end
  end

  # Oban Web — queue depth, retries, failures, kill/retry buttons.
  # Sits in its own scope because `oban_dashboard` creates its own
  # `live_session`, which Phoenix forbids nesting inside the
  # `:ministry` live_session above. Auth is enforced both at HTTP
  # entry (`:require_admin` pipeline) and on every LiveView mount
  # (`on_mount:` hook), matching what the `:ministry` scope does.
  scope "/ministry" do
    pipe_through [:browser, :require_admin]

    import Oban.Web.Router

    oban_dashboard("/oban", on_mount: [{GBrainWeb.Ministry.Auth, :require_admin}])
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

  # Brand sketch workshop. Mounted in every environment but gated to
  # signed-in @overton.xyz users via GBrainWeb.Auth.OvertonOnly so the
  # team can use it in staging and production. Anyone else gets a 404.
  #
  # The workshop hangs off /branding/plates/new; press plates live at
  # /branding/plates/:ts/:slug. Both halves go through the same
  # OvertonOnly hook so a session that loses standing mid-flight is
  # dropped on the next mount.
  scope "/", GBrainWeb.Internal do
    pipe_through [:browser, :require_overton]

    live_session :branding_workshop,
      on_mount: [{GBrainWeb.Auth.OvertonOnly, :require_overton}] do
      # Workshop sits at /new so the catch-all gallery detail route
      # (/branding/plates/:ts/:slug) below can stay parameterized
      # without colliding with the workshop URL.
      live "/branding/plates/new", PlatesWorkshopLive, :index
      live "/branding/plates", PlatesGalleryLive, :index
      live "/branding/plates/:ts/:slug", PlateLive, :show
      live "/branding/plates/:ts/:slug/confirmation", PlateConfirmationLive, :show
    end
  end

  # 301 the old workshop URL so any bookmarks / agents / docs that
  # still point at /branding/graphics land on the new path. Behind the
  # public marketing pipeline because the redirect itself should work
  # for anyone — gating happens at the destination.
  scope "/", GBrainWeb do
    pipe_through :browser

    get "/branding/graphics", Marketing.RedirectController, :workshop
  end

  # Press-plate proxy. Declared AFTER the internal :branding_workshop
  # live_session above so the static "/confirmation" segment in
  # /branding/plates/:ts/:slug/confirmation wins over this route's
  # dynamic :variant tail. Phoenix matches routes in declaration
  # order; reordering is the only way to make the LV-based
  # confirmation co-exist with the controller-based proxy under the
  # same /branding/plates/ root.
  scope "/", GBrainWeb.Marketing do
    pipe_through [:browser, :public_throttle]

    get "/branding/plates/:ts/:slug/:variant", PlateController, :show
  end
end
