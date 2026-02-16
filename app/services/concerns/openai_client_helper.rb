# Shared OpenAI client initialization and retry logic for image services.
#
# Used by ImageConceptService (gpt-4o chat) and ImageGenerationService (DALL-E 3).
# EmbeddingService has its own client logic with primary/backup key rotation.
#
# Retry flow:
#   attempt 1 → fail → wait 2s → attempt 2 → fail → wait 4s → attempt 3 → fail → raise
#
module OpenaiClientHelper
  extend ActiveSupport::Concern

  MAX_RETRIES = 3
  BASE_RETRY_DELAY = 2  # seconds

  private

  def openai_client
    @openai_client ||= begin
      api_key = Rails.application.credentials.dig(:openai, :api_key) || ENV["OPENAI_API_KEY"]
      raise "OpenAI API key not configured" unless api_key.present?
      OpenAI::Client.new(access_token: api_key, request_timeout: 120)
    end
  end

  def with_openai_retry(operation)
    retries = 0
    begin
      yield
    rescue Faraday::TooManyRequestsError, Faraday::ServerError => e
      retries += 1
      if retries <= MAX_RETRIES
        delay = BASE_RETRY_DELAY * (2**(retries - 1))
        Rails.logger.warn("[#{operation}] Retry #{retries}/#{MAX_RETRIES}, waiting #{delay}s: #{e.class}")
        sleep(delay)
        retry
      end
      Rails.logger.error("[#{operation}] Failed after #{MAX_RETRIES} retries: #{e.class}: #{e.message}")
      raise
    end
  end
end
