class EmbeddingService
  MODEL = "text-embedding-3-large"
  DIMENSIONS = 1536  # Using reduced dims for compatibility (large model supports this)

  # Retry configuration for rate limits
  MAX_RETRIES_PER_KEY = 5    # Increased from 3 for more resilience
  BASE_RETRY_DELAY = 4       # Increased from 2 for better backoff
  MAX_RETRY_DELAY = 120      # Cap at 2 minutes

  # OpenAI text-embedding-3-large: $0.13 per 1M tokens
  EMBEDDING_COST_PER_MILLION = 0.13

  class << self
    def embed(text)
      return nil if text.blank?

      start_time = Time.current
      truncated = text.truncate(8000)  # OpenAI limit
      usage = nil

      # Try primary key first, then backup
      result = with_retry_and_fallback("embed") do |client|
        response = client.embeddings(
          parameters: {
            model: MODEL,
            input: truncated,
            dimensions: DIMENSIONS
          }
        )
        usage = response["usage"]
        response.dig("data", 0, "embedding")
      end

      duration_ms = ((Time.current - start_time) * 1000).round
      input_tokens = usage&.dig("total_tokens")
      cost_cents = input_tokens ? (input_tokens * EMBEDDING_COST_PER_MILLION / 1_000_000.0 * 100) : nil
      ApiUsageLog.track!(
        service: "embedding", operation: "embed", model: MODEL,
        input_tokens: input_tokens, estimated_cost_cents: cost_cents,
        duration_ms: duration_ms, status: result ? "success" : "error",
        correlation_id: Thread.current[:active_job_id]
      )

      result
    rescue => e
      duration_ms = ((Time.current - start_time) * 1000).round if start_time
      ApiUsageLog.track!(
        service: "embedding", operation: "embed", model: MODEL,
        duration_ms: duration_ms, status: "error", error_class: e.class.name
      )
      raise
    end

    def embed_batch(texts)
      return [] if texts.blank?

      start_time = Time.current
      # Truncate but preserve blank positions (replace with placeholder to keep indices aligned)
      cleaned_texts = texts.map { |t| s = t.to_s.truncate(8000); s.blank? ? "empty" : s }
      usage = nil

      # Try primary key first, then backup
      result = with_retry_and_fallback("embed_batch") do |client|
        response = client.embeddings(
          parameters: {
            model: MODEL,
            input: cleaned_texts,
            dimensions: DIMENSIONS
          }
        )
        usage = response["usage"]
        response["data"].sort_by { |d| d["index"] }.map { |d| d["embedding"] }
      end

      duration_ms = ((Time.current - start_time) * 1000).round
      input_tokens = usage&.dig("total_tokens")
      cost_cents = input_tokens ? (input_tokens * EMBEDDING_COST_PER_MILLION / 1_000_000.0 * 100) : nil
      ApiUsageLog.track!(
        service: "embedding", operation: "embed_batch", model: MODEL,
        input_tokens: input_tokens, estimated_cost_cents: cost_cents,
        duration_ms: duration_ms, status: result.present? ? "success" : "error",
        metadata: { batch_size: cleaned_texts.size },
        correlation_id: Thread.current[:active_job_id]
      )

      if result.nil? || result.empty?
        Rails.logger.warn("[EmbeddingService] embed_batch returned #{result.nil? ? 'nil' : 'empty'} for #{cleaned_texts.size} texts — these chunks will have NO embeddings")
      end

      result || []
    rescue => e
      duration_ms = ((Time.current - start_time) * 1000).round if start_time
      ApiUsageLog.track!(
        service: "embedding", operation: "embed_batch", model: MODEL,
        duration_ms: duration_ms, status: "error", error_class: e.class.name,
        metadata: { batch_size: cleaned_texts&.size }
      )
      raise
    end

    private

    def with_retry_and_fallback(operation, &block)
      keys = available_keys
      if keys.empty?
        Rails.logger.error("[EmbeddingService] No API keys configured!")
        return nil
      end

      keys.each_with_index do |key_config, key_index|
        key_name = key_config[:name]
        client = build_client(key_config[:key])
        retries = 0

        begin
          return yield(client)
        rescue Faraday::TooManyRequestsError => e
          retries += 1

          # Parse Retry-After header if present
          retry_after = parse_retry_after(e.response)
          delay = if retry_after && retry_after > 0
            [retry_after, MAX_RETRY_DELAY].min
          else
            exponential_delay(retries)
          end

          if retries <= MAX_RETRIES_PER_KEY
            Rails.logger.warn("[EmbeddingService] #{operation} rate limited (#{key_name}). " \
              "Waiting #{delay}s (retry #{retries}/#{MAX_RETRIES_PER_KEY})...")
            sleep(delay)
            retry
          else
            Rails.logger.error("[EmbeddingService] #{operation}: #{key_name} exhausted after #{MAX_RETRIES_PER_KEY} retries")
            # Continue to next key
          end
        rescue Faraday::ServerError => e
          retries += 1
          delay = exponential_delay(retries)

          if retries <= MAX_RETRIES_PER_KEY
            Rails.logger.warn("[EmbeddingService] #{operation} server error (#{key_name}). " \
              "Waiting #{delay}s (retry #{retries}/#{MAX_RETRIES_PER_KEY})...")
            sleep(delay)
            retry
          else
            Rails.logger.error("[EmbeddingService] #{operation}: #{key_name} server errors exhausted")
            # Continue to next key
          end
        rescue => e
          Rails.logger.error("[EmbeddingService] #{operation} error (#{key_name}): #{e.class}: #{e.message}")
          return nil
        end
      end

      Rails.logger.error("[EmbeddingService] #{operation}: ALL KEYS EXHAUSTED - RAG search will fail!")
      nil
    end

    def exponential_delay(retry_count)
      # Exponential backoff: 4, 8, 16, 32, 64... capped at MAX_RETRY_DELAY
      delay = BASE_RETRY_DELAY * (2 ** (retry_count - 1))
      [delay, MAX_RETRY_DELAY].min
    end

    def parse_retry_after(response)
      return nil unless response
      header = response[:headers]&.dig("retry-after") || response[:headers]&.dig("Retry-After")
      return nil unless header
      value = header.to_i
      value.positive? ? value : nil
    end

    def available_keys
      keys = []

      primary = Rails.application.credentials.dig(:openai, :api_key) || ENV["OPENAI_API_KEY"]
      keys << { name: "primary", key: primary } if primary.present?

      backup = Rails.application.credentials.dig(:openai, :api_key_backup) || ENV["OPENAI_API_KEY_BACKUP"]
      keys << { name: "backup", key: backup } if backup.present?

      keys
    end

    def build_client(api_key)
      OpenAI::Client.new(access_token: api_key)
    end
  end
end
