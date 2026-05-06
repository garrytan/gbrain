# frozen_string_literal: true

# Load centralized constants from config/constants.yml
# Access via: AppConstants.chunking[:chunk_size]
module AppConstants
  CONFIG = Rails.application.config_for(:constants).deep_symbolize_keys.freeze

  # Chunking constants for embeddings/RAG
  def self.chunking
    CONFIG[:chunking]
  end

  # Batch processing defaults
  def self.batch_processing
    CONFIG[:batch_processing]
  end

  # Rate limiting
  def self.rate_limiting
    CONFIG[:rate_limiting]
  end

  # Error recovery
  def self.recovery
    CONFIG[:recovery]
  end

  # Thread ingestion
  def self.thread_ingestion
    CONFIG[:thread_ingestion]
  end

  # Post generation
  def self.post_generation
    CONFIG[:post_generation]
  end

  # RAG search settings
  def self.rag
    CONFIG[:rag]
  end

  def self.rag_distance_threshold
    rag[:distance_threshold]
  end

  def self.rag_multi_query_enabled
    rag[:multi_query_enabled] != false
  end

  def self.rag_reranking_enabled
    rag[:reranking_enabled] != false
  end

  # RAG discovery
  def self.rag_discovery
    CONFIG[:rag_discovery]
  end

  def self.max_rag_sources_per_bundle
    rag_discovery[:max_sources_per_bundle]
  end

  # Site config
  def self.site
    CONFIG[:site]
  end

  def self.site_host
    site[:host]
  end

  def self.site_base_url
    site[:base_url]
  end

  # Garry's Guide is a separate domain that serves the voter-guide pages.
  # Same Rails app, different host. ENV-overridable for staging/dev tests.
  def self.garrys_guide_host
    ENV["GARRYS_GUIDE_HOST"].presence ||
      (Rails.env.production? ? "garrysguide.org" : "garrysguide.lvh.me")
  end

  def self.garrys_guide_base_url
    ENV["GARRYS_GUIDE_BASE_URL"].presence ||
      (Rails.env.production? ? "https://garrysguide.org" : "http://#{garrys_guide_host}:#{ENV['PORT'] || 3000}")
  end

  def self.reply_domain
    site[:reply_domain]
  end

  def self.short_url_host
    site[:short_url_host]
  end

  def self.email_domains
    site[:email_domains]
  end

  def self.email_domain(category)
    email_domains[category.to_sym]
  end

  # Convenience accessors
  def self.chunk_size
    chunking[:chunk_size]
  end

  def self.chunk_overlap
    chunking[:chunk_overlap]
  end

  def self.max_retry_count
    recovery[:max_retry_count]
  end

  def self.stuck_threshold_hours
    recovery[:stuck_threshold_hours]
  end

  def self.max_thread_tweets
    thread_ingestion[:max_thread_tweets]
  end

  def self.max_quote_depth
    thread_ingestion[:max_quote_depth]
  end

  # Captain (news article API)
  def self.captain
    CONFIG[:captain]
  end

  # Web search
  def self.web_search
    CONFIG[:web_search]
  end

  # Source audit (Phase 3)
  def self.source_audit
    CONFIG[:source_audit]
  end

  # Shared lookup: returns matching advocacy org hash or nil for a given URL.
  # Used by ResearchBriefingConcern (display flag) and SourceAuditService (reject filter).
  def self.advocacy_org_for_url(url)
    return nil if url.blank?
    orgs = source_audit&.dig(:advocacy_organizations) || []
    return nil if orgs.empty?

    domain = URI.parse(url).host&.sub(/^www\./, "")&.downcase
    return nil if domain.blank?

    orgs.find { |org| org_domain = org[:domain].to_s.downcase; domain == org_domain || domain.end_with?(".#{org_domain}") }
  rescue StandardError
    nil
  end

  # Fact-check (Phase 3 MEGA / manual trigger)
  def self.fact_check
    CONFIG[:fact_check]
  end

  # Read document (image/PDF OCR in chat)
  def self.read_document
    CONFIG[:read_document]
  end

  # Citations (Anthropic Citations API)
  def self.citations
    CONFIG[:citations]
  end

  def self.citations_enabled?
    citations&.dig(:enabled) == true
  end

  # LLM channel config
  def self.channels
    CONFIG[:channels] || {}
  end

  def self.channel_model(channel)
    channels[channel.to_sym]
  end

  # Publication identity
  def self.publication_identity
    CONFIG[:publication_identity]
  end

  def self.editorial_stance
    publication_identity&.dig(:editorial_stance).to_s.strip
  end

  # Post generation convenience accessors
  def self.word_threshold_for_summary
    post_generation[:word_threshold_for_summary]
  end

  def self.summarization_token_threshold
    post_generation[:summarization_token_threshold]
  end

  def self.max_research_iterations
    post_generation[:max_research_iterations]
  end

  def self.max_llm_tokens
    post_generation[:max_llm_tokens]
  end

  def self.max_prompt_tokens
    post_generation[:max_prompt_tokens]
  end

  def self.min_publish_date
    Date.parse(post_generation[:min_publish_date])
  end

  def self.overall_timeout_minutes
    post_generation[:overall_timeout_minutes]
  end

  # Bundle dedup
  def self.bundle_dedup
    CONFIG[:bundle_dedup]
  end

  # Mosaic video editing API
  def self.mosaic
    CONFIG[:mosaic]
  end
end
