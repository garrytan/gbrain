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
end
