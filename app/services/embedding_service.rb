class EmbeddingService
  MODEL = "text-embedding-3-small"
  DIMENSIONS = 1536

  # Retry configuration for rate limits
  MAX_RETRIES_PER_KEY = 3
  BASE_RETRY_DELAY = 2  # seconds

  class << self
    def embed(text)
      return nil if text.blank?

      truncated = text.truncate(8000)  # OpenAI limit

      # Try primary key first, then backup
      result = with_retry_and_fallback("embed") do |client|
        response = client.embeddings(
          parameters: {
            model: MODEL,
            input: truncated
          }
        )
        response.dig("data", 0, "embedding")
      end

      result
    end

    def embed_batch(texts)
      return [] if texts.blank?

      # Filter and truncate
      cleaned_texts = texts.map { |t| t.to_s.truncate(8000) }.reject(&:blank?)
      return [] if cleaned_texts.empty?

      # Try primary key first, then backup
      result = with_retry_and_fallback("embed_batch") do |client|
        response = client.embeddings(
          parameters: {
            model: MODEL,
            input: cleaned_texts
          }
        )
        response["data"].sort_by { |d| d["index"] }.map { |d| d["embedding"] }
      end

      result || []
    end

    private

    def with_retry_and_fallback(operation, &block)
      keys = available_keys
      return nil if keys.empty?

      keys.each_with_index do |key_config, key_index|
        key_name = key_config[:name]
        client = build_client(key_config[:key])
        retries = 0

        begin
          return yield(client)
        rescue Faraday::TooManyRequestsError, Faraday::ServerError => e
          retries += 1
          if retries <= MAX_RETRIES_PER_KEY
            delay = BASE_RETRY_DELAY * (2 ** (retries - 1))  # Exponential backoff: 2, 4, 8s
            delay = [delay, 60].min
            Rails.logger.warn("EmbeddingService #{operation} rate limited (#{key_name}). Waiting #{delay}s before retry #{retries}/#{MAX_RETRIES_PER_KEY}...")
            sleep(delay)
            retry
          else
            # Exhausted retries for this key
            if key_index < keys.length - 1
              Rails.logger.warn("EmbeddingService #{operation}: #{key_name} exhausted after #{MAX_RETRIES_PER_KEY} retries, switching to backup key...")
            else
              Rails.logger.error("EmbeddingService #{operation} error after exhausting all keys: #{e.message}")
            end
            # Continue to next key
          end
        rescue => e
          Rails.logger.error("EmbeddingService #{operation} error (#{key_name}): #{e.message}")
          return nil
        end
      end

      nil  # All keys exhausted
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
