class EmbeddingService
  MODEL = "text-embedding-3-small"
  DIMENSIONS = 1536

  # Retry configuration for rate limits
  MAX_RETRIES = 5
  BASE_RETRY_DELAY = 2  # seconds

  class << self
    def embed(text)
      return nil if text.blank?

      retries = 0
      begin
        response = client.embeddings(
          parameters: {
            model: MODEL,
            input: text.truncate(8000)  # OpenAI limit
          }
        )

        response.dig("data", 0, "embedding")
      rescue Faraday::TooManyRequestsError, Faraday::ServerError => e
        retries += 1
        if retries <= MAX_RETRIES
          delay = BASE_RETRY_DELAY * (2 ** (retries - 1))  # Exponential backoff: 2, 4, 8, 16, 32s
          delay = [delay, 60].min  # Cap at 60 seconds
          Rails.logger.warn("EmbeddingService rate limited. Waiting #{delay}s before retry #{retries}/#{MAX_RETRIES}...")
          sleep(delay)
          retry
        else
          Rails.logger.error("EmbeddingService error after #{MAX_RETRIES} retries: #{e.message}")
          nil
        end
      rescue => e
        Rails.logger.error("EmbeddingService error: #{e.message}")
        nil
      end
    end

    def embed_batch(texts)
      return [] if texts.blank?

      # Filter and truncate
      cleaned_texts = texts.map { |t| t.to_s.truncate(8000) }.reject(&:blank?)
      return [] if cleaned_texts.empty?

      retries = 0
      begin
        response = client.embeddings(
          parameters: {
            model: MODEL,
            input: cleaned_texts
          }
        )

        response["data"].sort_by { |d| d["index"] }.map { |d| d["embedding"] }
      rescue Faraday::TooManyRequestsError, Faraday::ServerError => e
        retries += 1
        if retries <= MAX_RETRIES
          delay = BASE_RETRY_DELAY * (2 ** (retries - 1))
          delay = [delay, 60].min
          Rails.logger.warn("EmbeddingService batch rate limited. Waiting #{delay}s before retry #{retries}/#{MAX_RETRIES}...")
          sleep(delay)
          retry
        else
          Rails.logger.error("EmbeddingService batch error after #{MAX_RETRIES} retries: #{e.message}")
          []
        end
      rescue => e
        Rails.logger.error("EmbeddingService batch error: #{e.message}")
        []
      end
    end

    private

    def client
      @client ||= OpenAI::Client.new(
        access_token: Rails.application.credentials.dig(:openai, :api_key) || ENV["OPENAI_API_KEY"]
      )
    end
  end
end
