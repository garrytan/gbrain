source "https://rubygems.org"

# Bundle edge Rails instead: gem "rails", github: "rails/rails", branch: "main"
gem "rails", "~> 8.1.3"
# The modern asset pipeline for Rails [https://github.com/rails/propshaft]
gem "propshaft"
# Use postgresql as the database for Active Record
gem "pg", "~> 1.1"
gem "activerecord-clean-db-structure"  # Deterministic structure.sql output (column ordering, schema_migrations)
# Use the Puma web server [https://github.com/puma/puma]
gem "puma", ">= 5.0"
# Use the Falcon web server in production [https://github.com/socketry/falcon]
gem "falcon"
# Use JavaScript with ESM import maps [https://github.com/rails/importmap-rails]
gem "importmap-rails"
# Bundle JavaScript with esbuild [https://github.com/rails/jsbundling-rails]
gem "jsbundling-rails"
# Hotwire's SPA-like page accelerator [https://turbo.hotwired.dev]
gem "turbo-rails"
# Hotwire's modest JavaScript framework [https://stimulus.hotwired.dev]
gem "stimulus-rails"
# Build JSON APIs with ease [https://github.com/rails/jbuilder]
gem "jbuilder"

# Use Active Model has_secure_password [https://guides.rubyonrails.org/active_model_basics.html#securepassword]
gem "bcrypt", "~> 3.1.7"

# Garryslist: OAuth and utilities
gem "oauth2"
gem "doorkeeper"              # OAuth 2.1 provider for MCP server (per-user tokens)
gem "mcp"                     # MCP (Model Context Protocol) server SDK
gem "pagy"
gem "tailwindcss-rails"
gem "active_storage_validations"
gem "rack-attack"              # Rate limiting and throttling
gem "redis", "~> 5.0"          # Redis client for hit counters, cache, and throttle tracking
gem "connection_pool"           # Thread-safe Redis connection pooling

# AI Chat
gem "anthropic"
gem "ruby-openai"           # For embeddings (text-embedding-3-large)
gem "tiktoken_ruby"         # Token counting for budget management
gem "pg_query"              # SQL AST parsing for admin query_database tool (safety validation)

# File processing
gem "rubyzip"               # Zip file extraction for bulk writing sample upload

# X/Twitter
gem "twitter-text"          # Weighted character counting (URL=23, emoji=2, CJK=2)

# RAG and GIS
gem "neighbor"              # pgvector Rails integration
gem "activerecord-postgis-adapter"  # PostGIS support for district boundaries
gem "http"                  # For fetching screenshots
gem "firecrawl"             # Web scraping API for publication crawler

# Browser-local time rendering (Basecamp)
gem "local_time"

# Windows does not include zoneinfo files, so bundle the tzinfo-data gem
gem "tzinfo-data", platforms: %i[ windows jruby ]

# Use the database-backed adapters for Rails.cache, Active Job, and Action Cable
gem "solid_cache"
gem "solid_queue", github: "crmne/solid_queue", branch: "async-worker-execution-mode"
gem "solid_cable"

# Reduces boot times through caching; required in config/boot.rb
gem "bootsnap", require: false

# Deploy this application anywhere as a Docker container [https://kamal-deploy.org]
gem "kamal", require: false

# Use Active Storage variants [https://guides.rubyonrails.org/active_storage_overview.html#transforming-images]
gem "image_processing", "~> 1.2"

group :development, :test do
  # Load environment variables from .env
  gem "dotenv-rails"

  # See https://guides.rubyonrails.org/debugging_rails_applications.html#debugging-with-the-debug-gem
  gem "debug", platforms: %i[ mri windows ], require: "debug/prelude"

  # Audits gems for known security defects (use config/bundler-audit.yml to ignore issues)
  gem "bundler-audit", require: false

  # Static analysis for security vulnerabilities [https://brakemanscanner.org/]
  gem "brakeman", "~> 8.0", require: false

  # License compliance — blocks GPL/AGPL dependencies [https://github.com/pivotal/LicenseFinder]
  gem "license_finder", require: false

  # Omakase Ruby styling [https://github.com/rails/rubocop-rails-omakase/]
  gem "rubocop-rails-omakase", require: false

  # Ruby LSP for VS Code integration (format-on-save with RuboCop)
  gem "ruby-lsp", require: false
end

group :development do
  # Use console on exceptions pages [https://github.com/rails/web-console]
  gem "web-console"
end

group :development, :test do
  # Dev-mode Resend API shim — like letter_opener for Resend
  # Shim only activates in development (Rails.env.local?); test helpers available in test.
  gem "resend_robot"
end

group :test do
  # Use system testing [https://guides.rubyonrails.org/testing.html#system-testing]
  gem "capybara"
  gem "selenium-webdriver"

  # Mocking and stubbing
  gem "mocha"
end
gem "redcarpet"
gem "diffy"                  # Unified diff generation for digest email edits
gem "csv"
gem "aws-sdk-s3"
gem "stripe"
gem "resend"
gem "paper_trail"              # Version tracking for WritingVoice, WritingContext
gem "maxminddb"               # GeoIP lookup (MaxMind GeoLite2-City)

# Error tracking + structured logging
gem "sentry-ruby", "~> 6.5"
gem "sentry-rails", "~> 6.5"

gem "mission_control-jobs", "~> 1.1"

# Static site for admin docs
gem "sitepress-rails", github: "sitepress/sitepress", glob: "sitepress-rails/*.gemspec"
gem "markdown-rails"
