module PostWriterTools
  class SearchEvidenceTool < BaseTool
    def self.name = "search_evidence"

    def self.description
      "Search for evidence supporting or contradicting specific claims. " \
      "Provide claims you've extracted from the post body. Returns per-claim evidence " \
      "from Exa, Captain, Grok, Perplexity, and bundle cross-references. Takes ~10-15 seconds. " \
      "Use this for hybrid fact-checking where you extract and judge claims yourself."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          claims: {
            type: "array",
            description: "Claims to search evidence for",
            items: {
              type: "object",
              properties: {
                text: { type: "string", description: "The specific verifiable claim text" },
                category: { type: "string", description: "Claim category: statistic, attribution, date_timeline, entity, cause_effect, or other" },
                context_sentence: { type: "string", description: "The full sentence containing the claim for context" },
                has_existing_link: { type: "boolean", description: "Whether the claim already has a link in the post" },
                existing_link_url: { type: "string", description: "The existing link URL if has_existing_link is true" }
              },
              required: %w[text category context_sentence]
            }
          },
          body: {
            type: "string",
            description: "Optional: raw text to search against (for non-post contexts like X threads). If provided, used instead of the post body."
          }
        },
        required: ["claims"]
      }
    end

    def call(input)
      claims_input = input["claims"]
      return "No claims provided." if claims_input.blank?

      # Resolve body: explicit body param > post structured_content
      body = input["body"].presence || post.structured_content&.dig("body")
      return "No body content available. Provide a 'body' parameter or ensure the post has body content." unless body.present?

      existing_urls = (post.structured_content&.dig("sources") || []).filter_map { |s| s["url"] }

      service = FactCheckService.new(
        body: body,
        mode: :editor,
        existing_urls: existing_urls,
        post: post
      )

      result = service.search_evidence(claims_input)
      format_evidence(claims_input, result)
    rescue => e
      "Evidence search failed: #{e.message}"
    end

    private

    def format_evidence(claims_input, result)
      found_count = result.count { |_, v| v[:supporting].present? || v[:raw_sources]&.any? }
      output = "## Evidence Search Results\n\n"
      output += "Found evidence for #{found_count} of #{claims_input.size} claims.\n\n"

      claims_input.each_with_index do |claim, i|
        claim_id = "claim_#{i + 1}"
        ev = result[claim_id] || {}

        output += "### Claim #{i + 1}: #{claim["text"]}\n"
        output += "**Category:** #{claim["category"]}\n"
        output += "**Context:** #{claim["context_sentence"]}\n\n"

        if ev[:supporting].present?
          output += "**Supporting evidence:**\n#{ev[:supporting]}\n\n"
        end

        if ev[:contradicting].present?
          output += "**Contradicting evidence:**\n#{ev[:contradicting]}\n\n"
        end

        if ev[:best_source_url].present?
          source_badge = ev[:best_source_type] != "unknown" ? " [#{ev[:best_source_type]}]" : ""
          output += "**Best source#{source_badge}:** [#{ev[:best_source_title].presence || "Source"}](#{ev[:best_source_url]})\n\n"
        end

        raw = ev[:raw_sources] || []
        if raw.any?
          output += "**All sources (#{raw.size}):**\n"
          raw.each do |s|
            output += "- [#{s[:source]}] #{s[:title]} (#{s[:url]})\n"
          end
          output += "\n"
        end

        if ev[:supporting].blank? && raw.empty?
          output += "*No evidence found for this claim.*\n\n"
        end

        output += "---\n\n"
      end

      output
    end
  end
end
