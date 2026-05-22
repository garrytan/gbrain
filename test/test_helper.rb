ENV["RAILS_ENV"] ||= "test"
require_relative "../config/environment"

# Rails' maintain_test_schema re-shells `db:test:prepare` at test boot if any
# DB's schema looks out-of-date. `db:test:prepare` truncates schema_migrations
# on DBs with schema_dump: false (queue), which then makes queue look "pending"
# and crashes the suite. CI and bin/test-lane prepare all DBs explicitly before
# `bin/rails test`, so we don't need the auto-prepare.
ActiveRecord.maintain_test_schema = false

require "rails/test_help"
require "mocha/minitest"
# Mocha guardrail: raises if a test stubs a method that doesn't exist on the
# target. Catches helper-API drift (typos in :chat, renamed methods, missing
# constants) immediately rather than during the rare failure path.
Mocha.configure { |c| c.stubbing_non_existent_method = :prevent }
require "ostruct"
require_relative "test_helpers/session_test_helper"
require_relative "test_helpers/outlet_test_helper"
require_relative "test_helpers/authorization_test_helper"
require_relative "test_helpers/gate_test_helper"
require_relative "support/failure_scenario_helper"
require_relative "support/api_fixture_helpers"
require_relative "support/test_run_reporter"
require_relative "support/test_diagnostics"
require_relative "support/llm_stubs"
require_relative "evals/support/eval_logger"

# Track current test name for memory sampling attribution
module TestNameTracking
  def before_setup
    super
    TestDiagnostics.current_test_name = "#{self.class.name}##{name}"
  end
end
Minitest::Test.prepend(TestNameTracking)

# Touch heartbeat file after each test so bin/test-lane can detect stuck runs
if ENV["TEST_LANE_HEARTBEAT"]
  module HeartbeatOnTestComplete
    def after_teardown
      super
      FileUtils.touch(ENV["TEST_LANE_HEARTBEAT"])
    end
  end
  Minitest::Test.prepend(HeartbeatOnTestComplete)
end

# Net::HTTP-level safety net: any leaked external HTTP call becomes an
# immediate test failure with the current test name. Without this, parallel
# test workers can block for minutes on a single leaked socket because the
# worker label moves to the NEXT test before the wedge is noticed, making
# the displayed test name useless. Installed once at boot via Module#prepend
# (safer than alias_method+define_method, which can recursively chain if
# the setup block re-runs). Only blocks the external API hostnames the
# repo's test_helper otherwise mocks; localhost and PG pass through.
require "net/http"
module ExternalHttpTestGuard
  # Block long-timeout LLM/API endpoints whose leaks wedge parallel test
  # workers for minutes (Anthropic CLIENT_HARD_TIMEOUT is 600s). S3 and
  # similar are known pre-existing leaks but they fail fast (~seconds)
  # against missing prod buckets, so they're left as a separate cleanup.
  EXTERNAL_HOST_PATTERNS = [
    /\.anthropic\.com\z/, /\.openai\.com\z/,
    /\.firecrawl\./, /\.exa\.ai\z/, /\.perplexity\.ai\z/,
    /\.groq\.com\z/, /\.resend\.com\z/, /\.crustdata\.com\z/,
    /\.supadata\./, /vision\.googleapis\.com\z/
  ].freeze

  def request(req, body = nil, &block)
    host = address.to_s
    # Eval tests (PROMPT_EVAL=1) legitimately make real LLM API calls — that
    # is the whole point of the suite. The guard only exists to catch LEAKED
    # external calls in ordinary tests, so it must stand down under PROMPT_EVAL
    # (otherwise every live eval fails with a wrapped APIConnectionError).
    if ENV["PROMPT_EVAL"].blank? && EXTERNAL_HOST_PATTERNS.any? { |pat| host =~ pat }
      raise RuntimeError,
        "External HTTP leak in test '#{TestDiagnostics.current_test_name}' → " \
        "#{host}#{req.path rescue '?'}. Stub at the service layer " \
        "(e.g., Service.stubs(:method)) so parallel test workers don't wedge."
    end
    super
  end
end
Net::HTTP.prepend(ExternalHttpTestGuard)

# Always-on test telemetry — timing, progress, summary, JSON output.
# Uses DRb-safe aggregation from all parallel workers.
module Minitest
  def self.plugin_test_telemetry_init(options)
    reporter << TestRunReporter.new
  end
end
Minitest.extensions << "test_telemetry"

# Collect per-file timing for CI shard balancing.
# Uses a Minitest reporter so results from parallel workers (via DRb)
# flow back to the parent process automatically.
if ENV["CI_TIMING_OUTPUT"]
  require_relative "support/ci_timing_reporter"

  module Minitest
    def self.plugin_ci_timing_init(options)
      reporter << CiTimingReporter.new
    end
  end
  Minitest.extensions << "ci_timing"
end

module ActiveSupport
  class TestCase
    # Run tests in parallel with specified workers
    # threshold: 50 avoids parallel DB setup deadlocks for small test runs
    parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 16).to_i, threshold: 50)

    # Each parallel worker gets its own Redis DB (0–15) to prevent cross-worker flushdb races.
    # Redis default config supports DBs 0-15 (databases=16), so we use worker index directly.
    parallelize_setup do |worker|
      if ENV["REDIS_URL"].present?
        redis_db = worker
        Object.send(:remove_const, :REDIS_POOL)
        Object.const_set(:REDIS_POOL, ConnectionPool.new(size: 5, timeout: 3) do
          Redis.new(url: ENV["REDIS_URL"], db: redis_db)
        end)
      end

      # Start per-worker memory sampling (POST-fork — threads survive)
      TestDiagnostics.start_memory_sampling(worker)
    end

    # Setup all fixtures in test/fixtures/*.yml for all tests in alphabetical order.
    fixtures :all

    # ContentMedia uses self.table_name = "content_media" but
    # "content_media".classify returns "ContentMedium" (not "ContentMedia").
    # Without this mapping, Rails can't find the model class for content_media fixtures.
    set_fixture_class content_media: ContentMedia

    include OutletTestHelper
    include AuthorizationTestHelper
    include GateTestHelper

    # LLM stub helpers + per-file opt-out flag (commit 6 adds the setup gate
    # that reads this flag; commit 16 removes the global any_instance stub).
    class_attribute :_skip_global_llm_stubs, default: false
    include LlmStubs
    extend LlmStubs::ClassMethods

    # Add more helper methods to be used by all tests here...

    # Helper: build a 1536-dim embedding with value in first two dims, rest zeros.
    # Useful for testing vector search — chunks with similar dim values
    # will have low cosine distance to each other.
    def make_embedding(first_dim_value, second_dim_value = 0.0)
      emb = [0.0] * 1536
      emb[0] = first_dim_value
      emb[1] = second_dim_value
      emb
    end

    # Enable Rails caching with an in-memory store for cache integration tests
    def with_caching
      old_store = Rails.cache
      Rails.cache = ActiveSupport::Cache::MemoryStore.new
      old_perform = ActionController::Base.perform_caching
      ActionController::Base.perform_caching = true
      yield
    ensure
      Rails.cache = old_store
      ActionController::Base.perform_caching = old_perform
    end

    # Count SQL queries executed within a block (excluding SCHEMA and cached queries)
    def count_queries(&block)
      count = 0
      counter = ->(_name, _start, _finish, _id, payload) {
        count += 1 unless payload[:name] == "SCHEMA" || payload[:cached]
      }
      ActiveSupport::Notifications.subscribed(counter, "sql.active_record", &block)
      count
    end

    # Shared stub helper for digest writer tests.
    # Delegates to stub_anthropic_adapter so it inherits the factory-mock
    # contract and the PROMPT_EVAL gate.
    def stub_digest_writer_response(subject:, body:, article_selections: [], personal_references: {}, action_group_cta: nil)
      input = { subject: subject, body: body, personal_references: personal_references, article_selections: article_selections }
      input[:action_group_cta] = action_group_cta if action_group_cta
      stub_anthropic_adapter({
        tool_use: [{
          name: "write_digest_email",
          input: input
        }],
        usage: { input_tokens: 3500, output_tokens: 500 }
      })
    end

    # Shared stub helper for event email writer tests.
    def stub_event_email_writer_response(subject:, body:, personal_references: {})
      stub_anthropic_adapter({
        tool_use: [{
          name: "write_event_email",
          input: { subject: subject, body: body, personal_references: personal_references }
        }],
        usage: { input_tokens: 2000, output_tokens: 300 }
      })
    end

    # Shared stub helper for welcome email generator tests.
    def stub_welcome_email_response(subject:, body:)
      stub_anthropic_adapter({
        tool_use: [{
          name: "write_welcome_email",
          input: { subject: subject, body: body }
        }],
        usage: { input_tokens: 2000, output_tokens: 300 }
      })
    end

    # ─────────────────────────────────────────────────────────
    # Global stubs for external services
    # Tests should NEVER call real APIs unless explicitly testing integrations.
    # Use PROMPT_EVAL=1 for eval tests that need real LLM calls.
    # ─────────────────────────────────────────────────────────
    setup do
      # Flush Redis between tests to prevent cross-test state leakage
      REDIS_POOL.with { |r| r.respond_to?(:flushdb) && r.flushdb }

      unless ENV["PROMPT_EVAL"]
        # Stub X/Twitter API - only stub methods that make network calls
        # NOTE: full_text is NOT stubbed - it just parses data, no network call
        XApiService.any_instance.stubs(:fetch_tweet).returns(nil)
        XApiService.any_instance.stubs(:fetch_thread).returns([])
        XApiService.any_instance.stubs(:fetch_user_tweets).returns([])
        XApiService.any_instance.stubs(:lookup_users_by_ids).returns([])

        # Stub CrustData (LinkedIn enrichment)
        CrustDataService.any_instance.stubs(:enrich_by_linkedin_url).returns({
          "name" => "Test User",
          "headline" => "Software Engineer",
          "about" => "Stubbed LinkedIn profile"
        })
        CrustDataService.any_instance.stubs(:enrich_by_email).returns({
          "name" => "Test User",
          "headline" => "Software Engineer",
          "about" => "Stubbed LinkedIn profile"
        })

        # Stub LinkedIn redirect resolution (avoid real HTTP calls)
        ApplicantScreeningService.any_instance.stubs(:resolve_linkedin_redirect).returns(nil)

        # Stub Firecrawl (web scraping)
        FirecrawlService.stubs(:scrape).returns({
          content: "Stubbed article content",
          title: "Stubbed Title",
          metadata: {}
        })

        # Stub Captain (news article datasets)
        CaptainService.stubs(:available?).returns(false)
        CaptainService.stubs(:fetch_article).returns({
          title: "Stubbed Article", author: "Test Author", date: "2026-02-20",
          content: "Stubbed article content", chars: 100, url: "https://example.com", dataset: "washpost"
        })
        CaptainService.stubs(:search).returns({
          results: [], total_results: 0, query: "stubbed"
        })
        CaptainService.stubs(:search_all).returns({ results: [], errors: [] })

        # Stub Exa web search
        WebSearchService.stubs(:search).returns({
          results: [{ title: "Stubbed Web Result", url: "https://example.com/article",
                      content: "Stubbed web content for testing", published_date: "2026-02-20", score: 0.9 }],
          query: "stubbed", total: 1
        })
        WebSearchService.stubs(:available?).returns(false)

        # Stub Exa (news scan search)
        ExaService.any_instance.stubs(:search).returns([])

        # Stub Perplexity (source finder, fact-check evidence)
        PerplexityService.stubs(:search_for_sources).returns({
          answer: "Stubbed editorial brief", citations: [], usage: {}
        })
        PerplexityService.stubs(:verify_claim).returns({
          answer: "Stubbed verification", citations: [], usage: {}
        })
        PerplexityService.stubs(:search_for_writer_articles).returns({
          answer: "Stubbed writer articles", citations: [], usage: {}
        })

        # Stub URL metadata fetcher
        UrlMetadataService.stubs(:fetch).returns({})

        # Stub oEmbed (Instagram, TikTok, Threads)
        OembedService.any_instance.stubs(:fetch).returns({
          success: true, html: "<blockquote>Stubbed embed</blockquote>",
          title: "Stubbed Post", author_name: "testuser",
          thumbnail_url: "https://example.com/thumb.jpg"
        })

        # Stub Supadata transcript (TikTok, Instagram reels — no API key in CI)
        SupadataTranscriptService.any_instance.stubs(:fetch_url_transcript).returns(
          { success: false, error: "stubbed — no API key in tests" }
        )

        # Stub Groq clustering (source finder)
        GroqClusterService.any_instance.stubs(:cluster!).returns(nil)

        # Stub ArticleUrlClassifierService (nil = caller falls back to unfiltered)
        ArticleUrlClassifierService.any_instance.stubs(:filter_articles).returns(nil)
        ArticleUrlClassifierService.any_instance.stubs(:identify_venues).returns([])
        ArticleUrlClassifierService.any_instance.stubs(:classify_via_groq).returns(nil)

        # Stub Groq query simplifier (Captain search optimization)
        GroqQuerySimplifier.any_instance.stubs(:simplify).returns(nil)

        # Stub LLM adapters (not LlmClient - it's just a wrapper).
        # Skipped for test classes that declare uses_factory_llm_stubs! /
        # uses_real_llm_adapter! — those classes either install their own
        # factory mocks per-test or exercise the real adapter against the
        # SDK-level safety net below.
        unless self.class._skip_global_llm_stubs
          AnthropicAdapter.any_instance.stubs(:chat).returns({
            content: "Stubbed LLM response",
            tool_use: nil
          })
        end

        # Belt-and-suspenders: even if a test bypasses AnthropicAdapter#chat
        # (reaches into Anthropic::Client directly, or hits a different
        # AnthropicAdapter method like count_tokens, or the any_instance stub
        # doesn't apply due to a parallel-worker race), fail fast instead of
        # opening a real socket. CLIENT_HARD_TIMEOUT is 600s — without this
        # guard a leaked Anthropic call wedges a parallel test worker for
        # 10+ minutes before the worker label even moves to the next test,
        # which makes the bug look like the wrong test is hanging. Raising
        # here surfaces the actual leaking test (Minitest reports the failing
        # test by name in the FAILURES section).
        _leak_msg = "Real Anthropic API call leaked — AnthropicAdapter#chat stub did not catch. " \
          "Test must stub at the factory level (AnthropicAdapter.stubs(:for_channel)) " \
          "or use the global setup-block stub from test_helper.rb."
        Anthropic::Resources::Messages.any_instance.stubs(:create).raises(RuntimeError, _leak_msg)
        Anthropic::Resources::Messages.any_instance.stubs(:stream).raises(RuntimeError, _leak_msg)
        Anthropic::Resources::Messages.any_instance.stubs(:count_tokens).raises(RuntimeError, _leak_msg)

        # Stub Google Cloud Vision (OCR)
        GoogleVisionService.any_instance.stubs(:detect_text).returns({
          words: [{ text: "hello", bbox: { x: 0.1, y: 0.1, w: 0.1, h: 0.05 }, chars: [] }],
          lanes: [{ y_top: 0.08, y_bottom: 0.17, word_indices: [0] }],
          full_text: "hello"
        })

        # Stub embedding service (OpenAI)
        EmbeddingService.stubs(:embed).returns([0.1] * 1536)
        EmbeddingService.stubs(:embed_batch).returns([[0.1] * 1536])

        # QueryExpansionService and ChunkRerankingService use AnthropicAdapter
        # internally. The AnthropicAdapter stub above returns tool_use: nil,
        # which triggers both services' graceful fallbacks:
        # - expand(query) → [query] (pass-through)
        # - rerank(query, chunks) → chunks (original order)

        # Stub Grok search (xAI API)
        GrokSearchService.any_instance.stubs(:x_search).returns([
          { text: "Stubbed tweet result", author: "testuser", url: "https://x.com/testuser/status/123" }
        ])

        # Stub X API write operations (OAuth 2.0 user context)
        XApiService.any_instance.stubs(:create_tweet).returns({
          "data" => { "id" => "mock_tweet_id", "text" => "Stubbed tweet" }
        })
        XApiService.any_instance.stubs(:upload_media).returns({
          "data" => { "id" => "12345", "processing_info" => { "state" => "succeeded" } }
        })
        XApiService.any_instance.stubs(:delete_tweet).returns({
          "data" => { "deleted" => true }
        })

        # Stub election data source services (no real HTTP calls)
        VoteSmartService.any_instance.stubs(:http_get).returns({})
        CaSosService.any_instance.stubs(:http_get).returns({})
        SfElectionsService.any_instance.stubs(:http_get).returns([])

        # Stub geocoding services (AddressGeocodeService dependencies)
        CiceroDistrictService.any_instance.stubs(:lookup_coordinates).returns({ districts: {} })
        CiceroDistrictService.any_instance.stubs(:lookup_address).returns(nil)
        SfDistrictGis.stubs(:lookup).returns(nil)
        DistrictLookupService.stubs(:lookup_all).returns({})

        # Stub Stripe
        Stripe::Checkout::Session.stubs(:create).returns(
          OpenStruct.new(id: "cs_test_stub", url: "https://checkout.stripe.com/stub")
        )
      end
    end
  end
end
