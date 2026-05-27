Rails.application.routes.draw do
  # Short URL redirects (gli.st in prod, shorturl.garryslist.dev in staging)
  constraints(ShortUrlConstraint.new) do
    root to: "short_links#root", as: :short_link_root
    get "/:code", to: "short_links#redirect", as: :short_link_redirect,
        constraints: { code: /[a-z0-9]{6,8}/ }
  end

  # Authentication
  resource :session
  resources :passwords, param: :token
  resources :device_fingerprints, only: [:create]
  # Apply flow (single entry point for new users)
  get "apply", to: "applications#new", as: :apply
  post "apply", to: "applications#create"

  # Name validation (real name gate)
  post "validate_name", to: "name_validations#create"

  # Legacy registration route — redirect to /apply
  get "registration/new", to: redirect("/apply")
  get "registration", to: redirect("/apply")

  # OAuth
  get "auth/google", to: "oauth#google", as: :oauth_google
  get "auth/google/callback", to: "oauth#google_callback", as: :oauth_google_callback
  get "auth/google/link", to: "oauth#google_link", as: :link_google_account

  # Social verification OAuth
  get "auth/x", to: "social_auth#x", as: :social_auth_x
  get "auth/x/callback", to: "social_auth#x_callback", as: :social_auth_x_callback
  get "auth/x/org", to: "social_auth#x_org", as: :social_auth_x_org
  get "auth/linkedin", to: "social_auth#linkedin", as: :social_auth_linkedin
  get "auth/linkedin/callback", to: "social_auth#linkedin_callback", as: :social_auth_linkedin_callback
  delete "auth/:provider/disconnect", to: "social_auth#disconnect", as: :social_auth_disconnect

  # Agent session redeem — exchanges a short-lived :agent_session token
  # (minted via `bin/rails 'agents:token[email]'` on the Fly machine)
  # for an admin session cookie. Headless agents and curl navigate
  # here directly. See Agents::SessionsController.
  get "agents/login", to: "agents/sessions#show", as: :agents_login

  # Magic link auth
  post "auth/magic_link", to: "magic_links#create", as: :magic_link
  get "auth/magic_link/sent", to: "magic_links#sent", as: :magic_link_sent
  get "auth/magic_link/:token", to: "magic_links#show", as: :magic_link_token
  post "auth/check_email", to: "magic_links#check_email", as: :check_email
  get "auth/verify_email/:token", to: "linked_emails#verify", as: :verify_linked_email

  # Account settings
  resource :account, only: %i[show update] do
    patch :update_password, on: :member
    get :set_password, on: :member
    resources :linked_emails, only: %i[create destroy] do
      patch :make_primary, on: :member
    end
  end

  # Elections (voter guide + personalized ballot + race detail)
  scope "/elections" do
    get "/", to: "elections#index", as: :elections
    get "/all", to: "elections#all_races", as: :elections_all_races
    get "/methodology", to: "elections#methodology", as: :elections_methodology
    post "/lookup_address", to: "elections#lookup_address", as: :elections_lookup_address
    get "/races/:id", to: "elections#show_race", as: :election_race
    get "/ballot", to: redirect("/elections", status: 301)
  end

  # Offices (permanent civic reference)
  resources :offices, only: [:index, :show], param: :slug do
    get :races, on: :member
  end

  # Candidates (person profiles)
  get "/candidates/:slug", to: "candidates#show", as: :candidate

  # Ballot measures: standalone page retired in favor of the unified
  # /elections/all "All Races and Ballot Measures" page. Keep the named
  # route alive (some links/tests may still reference ballots_path) but
  # redirect to the unified page so old bookmarks land somewhere useful.
  get "/ballots", to: redirect("/elections/all", status: 301), as: :ballots

  # Redirects from old election URLs
  get "/elections/races", to: redirect("/offices", status: 301)
  get "/elections/candidates/:slug", to: redirect("/candidates/%{slug}", status: 301)
  get "/elections/measures", to: redirect("/elections/all", status: 301)

  # Event RSVP (token-based, no login required)
  get "rsvp/:token", to: "event_rsvps#show", as: :event_rsvp
  post "rsvp/:token", to: "event_rsvps#update"

  # Event waitlist (token-based, no login required)
  get "waitlist/:token", to: "event_waitlist#show", as: :event_waitlist

  # Public pages — Outlet:: namespace, scoped to Current.outlet's newsroom
  root "outlet/pages#home"
  post "join", to: "outlet/pages#capture_email", as: :capture_email
  # GET /join is a Sitepress page in the outlet's tree (GL only). RA's
  # tree omits it, so /join 404s on RA — the right answer (RA has no
  # mailing-list signup story).
  get "join", to: "outlet/static_pages#show", defaults: { resource_path: "join" }
  get "manifesto", to: redirect("/about-us", status: 301) # legacy URL
  get "team", to: redirect("/about-us", status: 301) # legacy URL
  post "invite", to: "invite_codes#create", as: :invite
  delete "invite", to: "invite_codes#destroy", as: :forget_invite
  post "article-join", to: "applications#quick_start", as: :article_join
  get "blocked", to: "outlet/pages#blocked"

  # Outlet static pages — served from app/outlets/<outlet>/pages/.
  # Named routes preserve the existing helpers (terms_path, privacy_path,
  # etc.) so callers don't change. The catch-all `sitepress_pages` mount
  # picks up any new file dropped into an outlet's pages tree without
  # needing a new route entry. Each named route resolves through the
  # SAME controller, which 404s on outlets whose pages tree omits the
  # file (so /terms exists on GL but 404s on RA).
  get "terms",         to: "outlet/static_pages#show", defaults: { resource_path: "terms" }
  get "privacy",       to: "outlet/static_pages#show", defaults: { resource_path: "privacy" }
  get "accessibility", to: "outlet/static_pages#show", defaults: { resource_path: "accessibility" }
  get "about-us",      to: "outlet/static_pages#show", defaults: { resource_path: "about-us" }, as: :about_us
  get "privacy/state", to: "outlet/static_pages#show", defaults: { resource_path: "privacy/state" }, as: :state_privacy
  # Plain Rails catch-all instead of Sitepress's `sitepress_pages` macro.
  # `sitepress_pages` mounts routes derived from a SPECIFIC site at boot
  # (and crashes on missing directories), but our outlet-Site selection
  # is per-request — the controller's `def site` reader resolves to
  # `Current.outlet&.site`. A plain wildcard route just delegates to the
  # controller and lets it pick the active outlet's Sitepress site.
  get "pages/*resource_path", to: "outlet/static_pages#show",
      as: :outlet_page, format: false
  # Search
  get "search", to: "outlet/search#index", as: :search

  # Feed
  get "feed", to: "outlet/pages#feed", as: :feed
  post "feed/load_more", to: "feeds#load_more", as: :load_more_feed

  # Article ideas (member submission)
  resources :article_ideas, only: [:new, :create, :show]

  # Membership
  resource :membership, only: %i[show create update], controller: "memberships" do
    post :checkout, on: :member
    post :evaluate_step, on: :member
    post :edit_application, on: :member
  end
  get "verification", to: redirect("/membership")
  post "verification", to: redirect("/membership")

  # Stripe webhooks
  post "webhooks/stripe", to: "stripe_webhooks#create"

  # Resend webhooks (email delivery events)
  post "webhooks/resend", to: "resend_webhooks#create"

  # Meta webhooks (data deletion callback required by Meta Platform Terms)
  post "webhooks/meta", to: "meta_webhooks#create"

  # Mosaic webhooks (video processing events)
  post "webhooks/mosaic", to: "mosaic_webhooks#create"

  # ActBlue webhooks (event ticket payments)
  post "webhooks/actblue", to: "actblue_webhooks#create"
  get "webhooks/meta/status", to: "meta_webhooks#status", as: :webhooks_meta_status

  # OG image redirect (for social crawlers that need .jpg extension)
  get "og/:id.jpg", to: "og_images#show", as: :og_image, constraints: { id: /\d+/ }

  # Email unsubscribe (token-based, no auth required)
  get   "unsubscribe/:token", to: "unsubscribes#show",   as: :email_unsubscribe
  patch "unsubscribe/:token", to: "unsubscribes#update", as: :email_do_unsubscribe
  # RFC 8058 one-click unsubscribe (machine endpoint for Gmail/Microsoft)
  post "unsubscribe/one_click/:token", to: "unsubscribes#one_click", as: :one_click_unsubscribe

  # Comment unsubscribe (token-based, no auth required)
  get "comments/unsubscribe/:token", to: "comments#unsubscribe_page", as: :comment_unsubscribe
  post "comments/unsubscribe/:token", to: "comments#unsubscribe", as: :comment_do_unsubscribe

  # Draft review (token-gated, no login required)
  get    "review/:token", to: "draft_reviews#show", as: :review
  post   "review/:token/comments", to: "draft_reviews#create_comment", as: :review_comment
  patch  "review/:token/comments/:id", to: "draft_reviews#update_comment", as: :review_comment_update
  delete "review/:token/comments/:id", to: "draft_reviews#destroy_comment", as: :review_comment_destroy

  # Blog
  resources :posts, only: %i[index show], controller: "outlet/posts" do
    collection do
      get :drafts
      get :feed, defaults: { format: :rss }
    end
    resources :comments, only: %i[create destroy]
  end

  # Action Groups
  resources :action_groups, only: [:index, :show] do
    post :join, on: :member
    delete :leave, on: :member
  end

  # Civic Impact Awards — members-only ballot (one-category-per-page wizard)
  resources :awards, only: [:show], param: :year, constraints: { year: /\d{4}/ } do
    resource :ballot, only: [:show, :create] do
      get "categories/:category_slug", to: "ballots#category",        as: :category
      patch "categories/:category_slug", to: "ballots#update_category"
    end
  end
  resources :action_group_suggestions, only: [:create]
  resources :action_group_topics, only: [:create] do
    post :vote, on: :member
    delete :unvote, on: :member
  end

  # Channels (Browse by Topic)
  resources :channels, only: [:index], controller: "outlet/channels"
  # Stories (Top Stories index + detail)
  resources :stories, only: [:index, :show], controller: "outlet/stories"

  # Meetings
  resources :meetings, only: [:index, :show] do
    member do
      post :chat, to: "meetings#create_message"
      get :messages, to: "meetings#messages"
      get :minutes, to: "meetings#minutes_tab"
    end
    resources :items, only: [:show], controller: "meeting_items" do
      post :toggle_interest, on: :member
    end
  end

  # Chat
  get "chat", to: "chat/conversations#index", as: :chat
  namespace :chat do
    resources :conversations, only: [:index, :show, :create, :destroy] do
      member do
        patch :update_metadata
        patch :select_workshop_image
      end
      resources :messages, only: [:create] do
        collection do
          post :stream
          post :greeting
        end
      end
    end
    resources :pending_tool_actions, only: [] do
      member do
        post :confirm
        post :reject
      end
    end
  end

  # Admin-only operational endpoints (requires admin cookie, returns 404 for non-admins)
  constraints ->(request) {
    request.cookie_jar.signed[CookieNames.admin].present?
  } do
    mount MissionControl::Jobs::Engine, at: "/jobs"
    get "health" => "health#show", as: :health_check
  end

  # Writer portal
  namespace :writer do
    root "posts#index"
    resources :posts, only: [:index, :show, :edit, :update] do
      member do
        post :approve
        post :reject
      end
      collection do
        post :sync
      end
    end
  end

  # Dev email UI provided by resend_robot gem (auto-injected routes at /dev/email)


  # Newsrooms (multi-tenant admin controllers — Newsrooms:: module, /newsrooms URL, newsrooms_* helpers)
  namespace :newsrooms, path: "newsrooms", as: "newsrooms" do
    # Guest-facing controllers (logged-in users, no membership required)
    # Home lives at /newsrooms (no /guest prefix in URL)
    get "/", to: "guest/home#show", as: :home

    scope ":newsroom_slug" do
      root "dashboard#show"

      namespace :guest do
        resources :invitations, only: [:show, :update]
      end

      # Channels
      resources :channels

      # Sources (X accounts)
      resource :sources, only: :show, controller: "sources" do
        resources :x, only: [:index, :show, :new, :create, :destroy], controller: "sources/x" do
          # Posts from this X account that landed in this newsroom.
          # Sync is a real resource on the posts collection — GET shows status
          # (last run, in-flight jobs, recent ingestions), POST kicks off a
          # new ingestion scoped to this newsroom.
          resources :posts, only: :index, controller: "sources/x/posts" do
            collection do
              resource :sync, only: [:show, :create], controller: "sources/x/syncs" do
                # Per-row retry for stuck/failed ingestions surfaced on the
                # status page. Scoped under :sync so the URL reads as
                # "create a retry on this sync."
                post "retries/:ingestion_id", action: :retry, as: :retry
              end
            end
          end
        end
      end

      # Team management
      resources :memberships, only: [:index, :edit, :update, :destroy]
      resources :invitations, only: [:index, :new, :create, :show, :destroy]

      resources :posts do
        member do
          get :generation_status
        end

      # Status transitions
      resource :approval,       only: [:show, :new, :create, :edit, :destroy], controller: "posts/approvals"
      resource :rejection,      only: [:new, :create, :destroy], controller: "posts/rejections"
      resource :archive,        only: [:new, :create], controller: "posts/archives"
      resource :visibility,     only: [:update], controller: "posts/visibilities"
      resource :classification, only: [:create], controller: "posts/classifications"
      resources :channels, only: [:index, :create, :destroy], controller: "posts/channels"

      # Bookmarks
      resource :bookmark, only: [:create, :update, :destroy], controller: "posts/bookmarks"

      # Pins
      resource :pin, only: [:create, :destroy], controller: "posts/pins" do
        get :positions, on: :collection
      end

      # Permalinks
      resources :permaslugs, only: [:index, :new, :create, :show, :destroy], controller: "posts/permaslugs" do
        patch :promote, on: :member
      end

      # Featured media
      resource :featured_media, only: [:show, :update, :destroy], controller: "posts/featured_media"

      # Call to action
      resource :call_to_action, only: [:show, :update, :destroy], controller: "posts/call_to_actions"

      # Byline (authors + override)
      resource :byline, only: [:show, :update], controller: "posts/bylines"

      # Media uploads
      resources :media_uploads, only: [:create, :show], controller: "posts/media_uploads"

      # Generation
      resources :regenerations, only: [:create, :show], controller: "posts/regenerations"
      resource  :reingest,      only: [:create], controller: "posts/reingests"

      # Source search
      resources :source_searches, only: [:create, :show], controller: "posts/source_searches"

      # AI images
      resources :image_concepts, only: [:create, :show], controller: "posts/image_concepts"
      resources :images,         only: [:create], controller: "posts/images"
      resources :captions,       only: [:show], controller: "posts/captions"

      # Fact check
      resource :fact_check, only: [:create, :show, :update], controller: "posts/fact_checks"

      # Writer chat
      resource :writer_chat, only: [:show, :create, :destroy], controller: "posts/writer_chats"

      # Editor sub-resource tabs
      resource :research, only: :show, controller: "posts/research"
      resource :sources,  only: :show, controller: "posts/sources"
      resource :status,   only: :show, controller: "posts/statuses"

      # Revision instructions
      resource :revision, only: [:update], controller: "posts/revisions"

      # Preview / review link
      resource :preview,     only: [:show], controller: "posts/previews"
      resource :review_link, only: [:create], controller: "posts/review_links"

      # Rendered media (for editor)
      resources :rendered_media, only: [:show], controller: "posts/rendered_media"

      # Versions
      resources :versions, only: [:index], controller: "posts/versions" do
        post :restore, on: :member
        get  :preview, on: :member
      end

      collection do
        get :pending
        get :published
        get :archived
        get :rejected
        get :generating_failed
      end
    end

    # Collection-level actions
    namespace :posts do
      resources :syncs,         only: [:create]
      resource  :bulk_reingest, only: [:create]
      resource  :generation,    only: [:new, :create]
      resource  :manual,        only: [:create]
    end
    end # scope :newsroom_slug
  end

  # Admin panel
  namespace :admin do
    root "dashboard#index"
    # Sitepress docs for admins (leading / on controller is standard Rails
    # "absolute controller" syntax — prevents namespace double-prefixing)
    scope :docs do
      get "/", to: "docs#show", as: :docs_root
      sitepress_pages controller: "/admin/docs", as: :doc
    end
    resources :stuck_jobs, only: [:index] do
      post :clear, on: :member
    end
    # Civic Impact Awards admin (categories, nominees, tallies)
    resources :awards do
      member { get :tallies }
      resources :award_categories, path: "categories" do
        resources :award_nominees, path: "nominees"
      end
    end
    resources :audit_events, only: [:index]
    resources :api_costs, only: [:index]
    resource :cron_dashboard, only: [:show], controller: "cron_dashboard"
    get "blocks", to: "blocks#index", as: :blocks
    resources :ip_blocks, only: [:create, :destroy]
    resources :device_blocks, only: [:create, :destroy]
    resources :identity_blocks, only: [:create, :destroy]
    resources :blocked_accounts, only: [:index, :show, :update] do
      collection do
        post :sync_and_process
        get :pipeline_status
      end
    end
    resources :organizations do
      delete :disconnect_x, on: :member
    end
    resources :users, only: %i[index show edit update] do
      resources :user_notes, only: %i[index create destroy]
      resources :linked_emails, only: %i[create destroy], controller: "linked_emails"
      resource :deletion, only: %i[new create], controller: "user_deletions"
      collection do
        get :search
        get :export
      end
      member do
        post :impersonate
        post :block
        post :unblock
        get :summary
        post :clear_bounce
        post :mark_replies_read
        post :toggle_reply_read
        post :toggle_comment_approval
        get :merge
        post :merge_preview
        post :merge_execute
      end
    end
    resources :user_deletions, only: %i[index]
    post "stop_impersonating", to: "users#stop_impersonating", as: :stop_impersonating
    resources :comments, only: [:index] do
      member do
        patch :hide
        patch :unhide
        patch :approve
        patch :reject
      end
    end
    resources :chats, only: %i[index show]
    resources :bookmark_folders, only: [:create, :destroy]
    resources :posts do
      member do
        patch :approve
        patch :reject
        patch :archive
        patch :unreject
        patch :hide
        patch :unhide
        patch :pin
        patch :unpin
        get :pinned_positions
        post :bookmark
        delete :unbookmark
        patch :update_bookmark
        post :regenerate
        post :reingest
        get :writer_chat
        post :execute_writer_plan
        patch :reclassify
        get :generation_status
        post :set_featured_media
        post :clear_featured_media
        post :add_permaslug
        patch "permaslugs/:permaslug_id/set_primary", action: :set_primary_permaslug, as: :set_primary_permaslug
        delete "permaslugs/:permaslug_id", action: :destroy_permaslug, as: :destroy_permaslug
        # Revision instructions
        patch :save_revision
        # Image upload
        post :upload_media
        get "media_status/:media_id", action: :media_status, as: :media_status
        # Source finder
        post :search_sources
        get :search_sources_status
        # AI image generation
        post :generate_image_concepts
        get :concept_generation_status
        post :generate_image
        get :caption_status
        get "render_media_card/:media_id", action: :render_media_card, as: :render_media_card
        # Fact check
        post :generate_fact_check
        get :fact_check
        patch :apply_fact_check
        # Editor preview + rendered media
        get :preview
        get :preview_fragment
        get "rendered_media/:media_id", action: :rendered_media, as: :rendered_media
        # Draft review link
        post :review_link
      end
      resources :post_versions, only: [:index, :show] do
        member do
          post :restore
          get :preview
        end
        collection do
          get :diff
        end
      end
      collection do
        get :pending
        get :published
        get :archived
        get :rejected
        get :generating_failed
        post :sync_garry
        post :sync_x_account
        post :reingest_all_failed
        post :generate_from_urls
      end
    end
    resources :bundle_merge_groups, only: [:index, :show] do
      collection do
        get :dashboard
      end
      member do
        post :merge
        post :dismiss
        delete :dismiss_candidate
        post :add_candidates
        get :search_candidates
        post :unmerge
      end
    end
    resources :memberships, only: %i[index show] do
      collection do
        get :review
        post :batch_generate_welcome
        post :batch_regenerate_welcome
        post :send_queued_welcomes
        post :retry_failed_welcomes
        post :retry_stuck_sending
        post :batch_generate_outreach
        post :send_queued_outreach
      end
      member do
        post :submit_draft
        get :review_detail
        post :approve
        post :reject
        post :unreject
        post :unapprove
        post :grant_lifetime
        post :resync_x
        post :resync_linkedin
        post :rescore
        post :regenerate_welcome
        post :skip
        post :unskip
        post :archive
        post :unarchive
        post :block
        patch :save_welcome_edits
        patch :save_outreach_edits
        post :generate_outreach
        post :send_outreach
        post :queue_outreach
        delete :delete_outreach
        post :decide
        post :simulate_reply
      end
    end
    resources :content_sources, only: %i[index show destroy] do
      collection do
        post :sync_blog_posts
      end
      member do
        post :rescore
      end
    end
    resources :x_accounts do
      collection do
        post :sync_all
      end
      member do
        post :sync
      end
    end
    scope "news_bias", controller: "news_bias", as: "news_bias" do
      get "/", action: :index
      post "analyze_all", action: :analyze_all
      post "analyze_article", action: :analyze_article
      post "analyze_url", action: :analyze_url
      post "create_and_analyze", action: :create_and_analyze
      get "publication/:id", action: :publication, as: :publication
      post "publication/:id/analyze", action: :analyze_publication, as: :analyze_publication
      post "publication/:id/regenerate_insight", action: :regenerate_insight, as: :regenerate_insight
      get "writers", action: :writer, as: :writer
      get "article/:id", action: :article, as: :article
    end
    scope "news_bias/figures", controller: "news_bias_figures", as: "news_bias_figures" do
      get "/", action: :index
      get "/:id", action: :show, as: :show
    end
    scope "news_bias/entities", controller: "news_bias_entities", as: "news_bias_entities" do
      get "/", action: :index
      get "/:id", action: :show, as: :show
    end
    # news_bias show must be AFTER figures/entities to avoid :id catch-all conflict
    get "news_bias/:id", to: "news_bias#show", as: "news_bias_show"

    resources :publications do
      member do
        post :analyze
        post :sync
      end
      collection do
        post :sync_all
      end
    end
    resources :stories do
      member do
        patch :publish
        patch :archive
        patch :unarchive
        patch :promote
        patch :pin
        patch :unpin
        get :pinned_positions
        post :regenerate
        get :generation_status
        post :add_post
        delete :remove_post
        patch :set_representative
        post :merge
        post :scan_channels
        post :scan_story
        get :scan_status
        post :create_post_from_cluster
      end
      collection do
        post :reingest_all
      end
    end
    scope "story_finder", controller: "story_finder", as: "story_finder" do
      get "/", action: :index
      post "scan_all", action: :scan_all
      get "scan_status", action: :scan_status
    end
    resources :civic_alerts, only: [:index]
    resources :channels, only: [:index, :show, :edit, :update] do
      member do
        post :regenerate_summary
        get :summary_status
        post :scan_now
        get :scan_status
      end
    end
    resources :content_bundles, only: [:index, :show] do
      member do
        post :resync
      end
    end
    resources :x_posts, only: [:index, :show] do
      member do
        post :reprocess
        post :resync
        post :reingest
        post :force_ingest
      end
    end
    resources :x_threads do
      collection do
        post :quick_compose
        get :quote_tweet_preview
        get :by_post
        get :designer
      end
      member do
        post :regenerate
        post :edit_tweet
        get :generation_status
        post :upload_media
        post :schedule
        post :unschedule
        post :post_now
        post :retry_post
        post :mine_atoms
        post :assemble
        post :reset_to_draft
        patch :update_posting_mode
      end
    end
    resources :video_gens, only: [:index, :new, :create, :show] do
      member do
        post :approve
        post :reject
        post :retry
        post :resubmit_mosaic
        post :update_script
        post :submit_to_mosaic
        post :post_to_x
        get :generation_status
      end
    end
    resources :background_runs, only: [:index]
    resources :processing_runs, only: [:index, :show] do
      member do
        post :retry
        post :reingest
      end
      collection do
        get :stats
        post :retry_all_failed
      end
    end
    resources :content_media, only: [:index, :show, :edit, :update] do
      member do
        post :set_thumbnail
        post :toggle_takedown
        post :analyze
        post :reprocess
        get :analysis_status
      end
      collection do
        post :ingest_url
      end
    end
    resources :takedowns, only: [:destroy]
    resources :action_groups do
      resources :topics, controller: "action_group_topics", only: [:destroy]
      collection do
        patch :reorder
      end
    end
    resources :action_group_suggestions, only: [:index] do
      post :approve, on: :member
      post :reject, on: :member
    end
    resources :events do
      member do
        post :invite
        post :reset_invitation
        patch :campaign_settings
        post :batch_invite_above_threshold
        patch :update_invitation_status
      end
      resources :actblue_csv_imports, only: [:create]
      resource :you_should_meet, controller: "events/you_should_meet", only: [:show] do
        post :generate
        get :generation_status
        post :suggest_move
        post :move_member
        post :regenerate_talking_points
        post :update_meeting_area
        get "group/:id", action: :group_show, as: :group_show
        get "group/:id/print", action: :group_print, as: :group_print
      end
    end
    resources :elections, only: [:index, :show, :create] do
      member do
        post :generate_all_bios
        post :generate_all_summaries
        get :enrichment_status
        post :approve_all_pending
      end
      resources :races, only: [:create, :update, :destroy] do
        member do
          post :approve
          post :reject
          get :body
        end
      end
      resources :candidacies, only: [:create, :update, :destroy] do
        member do
          post :generate_bio
        end
        resource :photo, only: [:update, :destroy], controller: "candidacy_photos"
      end
      resources :ballot_measures, only: [:create, :update, :destroy] do
        member do
          post :approve
          post :reject
          post :generate_summary
        end
      end
      resources :race_change_alerts, only: [] do
        member do
          post :approve
          post :dismiss
        end
      end
    end
    resources :ballotpedia_imports, only: [:index, :show, :create] do
      member { get :import_status }
    end
    resource :user_map, only: [:show] do
      get :data, on: :member
      get :summary, on: :member
      get :users_in_bounds, on: :member
    end
    resources :duplicates, only: [:index]
    resources :feature_flags, only: [:index, :update]

    resource :captain, only: [:show], controller: "captain" do
      post :test_query, on: :member
    end

    resources :actblue_webhook_events, only: [:index, :show] do
      member do
        post :resolve
      end
    end

    # Odo Workbench: voice + context management
    namespace :odo do
      root to: "workbench#index"
      resources :users, only: [:show] do
        resources :voices, controller: "voices" do
          member do
            post :extract
            post :activate
            post :archive
            post :add_sources
            get :extraction_status
            post :synthesize
            delete :remove_source
            post :toggle_source
            post :discover_articles
            post :add_discovered
            post :upload_zip
            post :resynthesize
          end
        end
        resources :contexts, controller: "contexts" do
          member { post :clone_context }
        end
      end
      resource :lab, only: [:show], controller: "lab" do
        post :generate
        post :run_eval
        post :auto_eval
        get :run_status
        get :run_log
        get :runs_list
      end
    end

    resource :deliverability, only: [:show], controller: "deliverability" do
      post :run_spam_test, on: :member
      post :cancel_spam_test, on: :member
      post :import_spam_tests, on: :member
      get :import_status, on: :member
      get "spam_test_status/:id", action: :spam_test_status, as: :spam_test_status, on: :member
      get "spam_test/:id", action: :spam_test_detail, as: :spam_test_detail, on: :member
      get "spam_test/:id/preview", action: :spam_test_preview, as: :spam_test_preview, on: :member
    end
    resource :email_stats, only: [:show], controller: "email_stats"
    resources :email_runs, only: [:index]
    resources :generic_email_runs, only: [:create, :show] do
      member do
        get :builder
        post :generate
        get :review
        get :generation_status
        post :send_queued
        post :retry_failed
        post :regenerate
        post :approve_all
        patch :update_subject
        post :archive
        post :restore
      end
      resources :emails, controller: "generic_email_run_user_emails", only: [:show, :update] do
        member do
          post :preview
          post :approve
          post :unapprove
          post :skip
          post :unskip
          post :send_single
          post :reset
          post :regenerate
        end
      end
    end

    # Polymorphic block CRUD for EventEmailRun and GenericEmailRun. Whitelisted
    # in Admin::EmailBlocksController#set_runnable.
    scope "block_runs/:runnable_type/:runnable_id" do
      resources :email_blocks, only: [:create, :update, :destroy], controller: "email_blocks"
      post "email_blocks/reorder", to: "email_blocks#reorder", as: :reorder_email_blocks
    end

    resources :digests, only: [:index, :show, :create] do
      member do
        get :generation_status
        post :send_queued
        post :retry_failed
        post :regenerate
        post :approve_all
        post :toggle_pause
        post :force_ready
        post :archive
        post :restore
      end
      resources :emails, controller: "user_emails", only: [:index, :show, :update] do
        member do
          post :preview
          post :approve
          post :skip
          post :unskip
          post :send_single
          post :reset
          post :regenerate
          post :simulate_reply
        end
      end
    end

    # Inbox: keyboard-driven email conversation management
    resources :inbox, only: [:index, :show], controller: "inbox" do
      collection do
        get :rewrites
        get :conversation
        get :article_idea_detail
        post :send_queued
        post :retry_failed
        post :skip_reply
        post :unskip_reply
        post :generate_response
        post :create_reminder
        post :skip_article_idea
        post :unskip_article_idea
        post :generate_from_idea
      end
    end
    resources :inbox_responses, only: [:show, :update] do
      member do
        post :approve
        post :send_single
        post :skip
        post :unskip
        post :unapprove
        post :regenerate
      end
    end

    # Highlighter tool: OCR + AI highlighting for screenshots
    resource :highlighter, only: [:show], controller: "highlighter" do
      post :ocr, on: :member
      post :analyze, on: :member
      post :save_regions, on: :member
      post :composite, on: :member
      get :download, on: :member
    end
    resources :highlight_sets, only: [], controller: "highlighter" do
      member do
        get "/", action: :show_highlight_set, as: ""
        delete "/", action: :destroy_highlight_set
      end
    end
  end

  # Dev-only flash preview
  if Rails.env.development?
    get "flash", to: "dev/flash#index", as: :flash_preview
    post "flash/trigger", to: "dev/flash#trigger", as: :flash_trigger

    # Mockups — UI prototypes (no backend)
    get "mockups/event_tickets", to: "mockups#event_tickets", as: :mockup_event_tickets
    post "mockups/event_tickets/purchase", to: "mockups#purchase_ticket", as: :mockup_purchase_ticket
    get "mockups/event_tickets_admin", to: "mockups#event_tickets_admin", as: :mockup_event_tickets_admin
  end

  # Dev toolbar quick-login. Routes are mounted ONLY in development or
  # test — not staging, not production, not env-var-overridable. The
  # route literally does not exist (404) anywhere except a real local
  # dev server or a Playwright test runner. Test env is required so the
  # e2e suite (test/e2e/dev-toolbar.spec.ts, admin-layout.spec.ts) can
  # log in. The Dev::SessionsController adds an additional
  # `request.local?` check at runtime as a second physical wall.
  if Rails.env.development? || Rails.env.test?
    post "dev/login", to: "dev/sessions#create", as: :dev_login
    delete "dev/logout", to: "dev/sessions#destroy", as: :dev_logout
    post "dev/set_outlet", to: "dev/outlets#update", as: :dev_set_outlet
    get "dev/api_key", to: "dev/sessions#api_key", as: :dev_api_key
  end

  # OAuth 2.1 provider (Doorkeeper) — MCP clients authenticate here
  use_doorkeeper

  # API (beacon endpoints + CLI tools)
  namespace :api do
    resources :article_views, only: :create
    get "tools", to: "tools#index"
    post "tools/call", to: "tools#call"

    # ChangeSet confirm surface. apply/revert are NOT brain/MCP tools —
    # only the operator's Confirm click in hosted-gbrain (server-side,
    # Bearer-authed) reaches these, so the AI can never write directly.
    resources :change_sets, only: [:show] do
      member do
        post :apply
        post :revert
        post :reject
      end
    end

    # Generic operator image upload — returns a stable GL URL the brain
    # can reference when proposing a logo/photo change.
    resources :uploads, only: :create
  end

  # MCP server endpoint (Streamable HTTP transport)
  match "/api/mcp", to: "api/mcp#handle", via: [:get, :post, :delete]

  # CSP violation reports
  post "csp-violations", to: "csp_violations#create"

  # Health check (Fly.io uses /up — /health is behind admin cookie constraint above)
  get "up" => "rails/health#show", as: :rails_health_check

  # Playwright E2E test helpers (test env only)
  if Rails.env.test?
    get "test/magic_link_token", to: "test_support#magic_link_token"
    get "test/draft_review_token", to: "test_support#draft_review_token"
    get "test/reply_to_address", to: "test_support#reply_to_address"
  end

  # Error pages. Reached via `config.exceptions_app = routes` (set in
  # config/application.rb) — Rails dispatches a sub-request to /<status>
  # on the corresponding exception class so the outlet-aware
  # ErrorsController renders an outlet-themed page (RA gets its 8-bit
  # treatment via app/outlets/root_access/views/errors/<name>.html.erb).
  #
  # public/*.html statics for these statuses are deleted — they would
  # otherwise be served by `ActionDispatch::Static` on direct GET and
  # shadow the dynamic templates. If Rails itself can't render the
  # dynamic page (DB down, app boot failure), the user sees Rails'
  # minimal text fallback.
  match "/404", to: "errors#not_found",            via: :all
  match "/422", to: "errors#unprocessable_entity", via: :all
  match "/429", to: "errors#too_many_requests",    via: :all
  match "/500", to: "errors#server_error",         via: :all
end
