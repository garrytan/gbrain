# Handles sf.gov meeting document discovery for the Police Commission.
#
# sf.gov is a modern CMS that renders content via JavaScript, so we can't
# scrape it with simple HTTP requests. Falls back to Exa web search scoped
# to sf.gov domain, which is more reliable than open-web search.
#
# This is effectively an Exa search with a site: constraint — much more
# targeted than the generic ExaDocumentSource.
#
module DocumentSources
  class SfgovDocumentSource
    include VerboseLogging

    def initialize(config, exa: nil, adapter: nil, verbose: false)
      @meetings_url = config["meetings_url"]
      @exa = exa || ExaService.new(verbose: verbose)
      @adapter = adapter || AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU)
      @verbose = verbose
      self.verbose_logging = verbose
    end

    def discover_agenda(meeting)
      search_for_document(meeting, "agenda")
    end

    def discover_minutes(meeting)
      search_for_document(meeting, "minutes")
    end

    private

    def search_for_document(meeting, doc_type)
      body_name = meeting.office&.title || meeting.body_name
      date_str = meeting.starts_at&.strftime("%B %d, %Y")

      query = "site:sf.gov #{body_name} #{doc_type} #{date_str}"
      log "[SfgovSource] Searching: #{query}"

      results = @exa.search(query: query, num_results: 5)
      return nil if results.empty?

      # Ask LLM to pick the best URL
      pick_best_url(results, doc_type, body_name)
    rescue ExaService::Error => e
      log "[SfgovSource] Search failed: #{e.message}"
      nil
    end

    def pick_best_url(results, doc_type, body_name)
      results_text = results.each_with_index.map do |r, i|
        "[#{i + 1}] #{r[:title]}\n    URL: #{r[:url]}"
      end.join("\n\n")

      response = @adapter.chat(
        messages: [{
          role: "user",
          content: <<~PROMPT
            I need the official #{doc_type} for: #{body_name}
            Results:
            #{results_text}
            Return ONLY the URL, or "NONE" if none match.
          PROMPT
        }],
        max_tokens: 256
      )

      url = response[:content].to_s.strip
      return nil if url == "NONE" || url.blank?

      url = url.match(%r{https?://[^\s"'<>]+})&.[](0)
      return nil unless url

      log "[SfgovSource] Found: #{url}"
      url
    end
  end
end
