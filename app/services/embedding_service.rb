class EmbeddingService
  MODEL = "text-embedding-3-small"
  DIMENSIONS = 1536

  class << self
    def embed(text)
      return nil if text.blank?

      response = client.embeddings(
        parameters: {
          model: MODEL,
          input: text.truncate(8000)  # OpenAI limit
        }
      )

      response.dig("data", 0, "embedding")
    rescue => e
      Rails.logger.error("EmbeddingService error: #{e.message}")
      nil
    end

    def embed_batch(texts)
      return [] if texts.blank?

      # Filter and truncate
      cleaned_texts = texts.map { |t| t.to_s.truncate(8000) }.reject(&:blank?)
      return [] if cleaned_texts.empty?

      response = client.embeddings(
        parameters: {
          model: MODEL,
          input: cleaned_texts
        }
      )

      response["data"].sort_by { |d| d["index"] }.map { |d| d["embedding"] }
    rescue => e
      Rails.logger.error("EmbeddingService batch error: #{e.message}")
      []
    end

    private

    def client
      @client ||= OpenAI::Client.new(
        access_token: Rails.application.credentials.dig(:openai, :api_key) || ENV["OPENAI_API_KEY"]
      )
    end
  end
end
