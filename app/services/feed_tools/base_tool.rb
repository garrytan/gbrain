module FeedTools
  class BaseTool
    def self.name
      raise NotImplementedError
    end

    def self.description
      raise NotImplementedError
    end

    def self.input_schema
      raise NotImplementedError
    end

    def self.to_tool_definition
      {
        name: name,
        description: description,
        input_schema: input_schema
      }
    end

    def initialize(user: nil)
      @user = user
    end

    def call(input)
      raise NotImplementedError
    end

    protected

    def bundle_to_hash(bundle)
      source = bundle.root_content_source
      {
        bundle_id: bundle.id,
        bundle_type: bundle.bundle_type,
        source_type: source.source_type,
        title: source.title,
        content: source.raw_content&.truncate(500),
        url: source.source_url,
        author: source.metadata&.dig("author_username") || source.author || "Garry's List",
        published_at: source.published_at&.iso8601,
        affinity_score: source.affinity_score,
        context_summary: bundle.has_context? ? "Has thread/quote context" : nil
      }
    end

    private

    attr_reader :user
  end
end
