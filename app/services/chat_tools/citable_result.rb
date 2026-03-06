# frozen_string_literal: true

# Shared concern for chat tools that return Anthropic Citations API document blocks.
# Include in any tool that needs to return citable documents instead of formatted strings.
#
# Usage:
#   include ChatTools::CitableResult
#
#   def format_as_documents(sources)
#     sources.map do |s|
#       build_document_block(
#         content: s.text,
#         title: s.title,
#         context_metadata: { source_id: s.id, url: s.url, source_type: "article" }
#       )
#     end
#   end
module ChatTools
  module CitableResult
    extend ActiveSupport::Concern

    private

    # Build a single document block for the Anthropic Citations API.
    #
    # @param content [String] The citable text content
    # @param title [String] Document title (appears in citation response as document_title)
    # @param context_metadata [Hash] Key-value pairs packed into the context field.
    #   The context field is passed to the model but NOT used for citation text.
    #   Use it to pack source_id, url, source_type for citation resolution.
    # @return [Hash] A document block ready for tool_result content array
    def build_document_block(content:, title:, context_metadata:)
      {
        type: "document",
        source: { type: "text", media_type: "text/plain", data: content.to_s.presence || "(no content)" },
        title: (title.to_s.presence || "Untitled").truncate(200),
        context: context_metadata.map { |k, v| "#{k}:#{CGI.escape(v.to_s)}" }.join("|"),
        citations: { enabled: true }
      }
    end
  end
end
