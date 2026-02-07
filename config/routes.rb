Rails.application.routes.draw do
  # Authentication
  resource :session
  resources :passwords, param: :token
  resource :registration, only: %i[new create]

  # OAuth
  get "auth/google", to: "oauth#google", as: :oauth_google
  get "auth/google/callback", to: "oauth#google_callback", as: :oauth_google_callback

  # Account settings
  resource :account, only: %i[show update] do
    patch :update_password, on: :member
  end

  # Public pages
  root "pages#home"
  post "join", to: "pages#capture_email", as: :capture_email
  get "join", to: "pages#join"
  get "team", to: "team#index"
  post "invite", to: "invite_codes#create", as: :invite
  delete "invite", to: "invite_codes#destroy", as: :forget_invite
  post "subscribe", to: "email_subscribers#create", as: :subscribe
  get "terms", to: "pages#terms"
  get "privacy", to: "pages#privacy"
  get "manifesto", to: "pages#manifesto"
  get "privacy/state", to: "pages#state_privacy", as: :state_privacy
  get "homepage2", to: "pages#home_v1", as: :homepage2

  # Feed
  get "feed", to: "pages#feed", as: :feed
  post "feed/load_more", to: "feeds#load_more", as: :load_more_feed

  # Home chat (email capture + instant chat start)
  post "start-chat", to: "home_chat#start", as: :home_chat_start
  post "complete-signup", to: "home_chat#complete_signup", as: :complete_signup

  # Membership
  resource :membership, only: %i[show create update], controller: "memberships" do
    post :checkout, on: :member
    post :evaluate_step, on: :member
  end
  get "verification", to: redirect("/membership")
  post "verification", to: redirect("/membership")

  # Stripe webhooks
  post "webhooks/stripe", to: "stripe_webhooks#create"

  # OG image redirect (for social crawlers that need .jpg extension)
  get "og/:id.jpg", to: "og_images#show", as: :og_image, constraints: { id: /\d+/ }

  # Blog
  resources :posts, only: %i[index show] do
    collection do
      get :drafts
    end
    resources :comments, only: %i[create destroy]
  end

  # Channels (Browse by Topic)
  resources :channels, only: [:index]

  # Chat
  get "chat", to: "chat/conversations#index", as: :chat
  namespace :chat do
    resources :conversations, only: [:index, :show, :create, :destroy] do
      resources :messages, only: [:create] do
        collection do
          post :stream
          post :greeting
        end
      end
    end
  end

  # Solid Queue dashboard (admin only)
  constraints ->(request) {
    session_record = Session.find_by(id: request.cookie_jar.signed[:session_id])
    session_record&.user&.admin?
  } do
    mount MissionControl::Jobs::Engine, at: "/jobs"
  end

  # Admin panel
  namespace :admin do
    root "dashboard#index"
    resources :organizations
    resources :users, only: %i[index show edit update] do
      member do
        post :impersonate
        get :summary
      end
    end
    post "stop_impersonating", to: "users#stop_impersonating", as: :stop_impersonating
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
        post :regenerate
        post :reingest
        get :generation_status
        post :set_featured_media
        post :clear_featured_media
        post :add_permaslug
        patch "permaslugs/:permaslug_id/set_primary", action: :set_primary_permaslug, as: :set_primary_permaslug
        delete "permaslugs/:permaslug_id", action: :destroy_permaslug, as: :destroy_permaslug
        # Revision instructions
        patch :save_revision
        # Image upload
        post :upload_image
        get "media_status/:media_id", action: :media_status, as: :media_status
      end
      collection do
        get :pending
        get :published
        get :archived
        get :rejected
        get :generating_failed
        post :sync_garry
        post :reingest_all_failed
      end
    end
    resources :memberships, only: %i[index show] do
      member do
        post :approve
        post :reject
        post :grant_lifetime
      end
    end
    resources :team_members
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
    resources :publications do
      member do
        post :analyze
        post :sync
      end
      collection do
        post :sync_all
      end
    end
    resources :channels, only: [:index, :edit, :update] do
      member do
        post :regenerate_summary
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
    resources :processing_runs, only: [:index, :show] do
      member do
        post :retry
        post :reingest
      end
      collection do
        get :stats
      end
    end
    resources :content_media, only: [] do
      member do
        post :set_thumbnail
      end
    end
    resources :email_subscribers, only: [:index, :destroy] do
      collection do
        get :export
      end
    end
  end

  # Health checks
  get "up" => "rails/health#show", as: :rails_health_check
  get "health" => "health#show", as: :health_check
end
