# Wraps the existing Exa + Haiku URL discovery logic as a fallback document source.
#
# Used for offices without a configured document source type.
# Delegates to the original MeetingDocumentDiscoveryService search logic.
#
module DocumentSources
  class ExaDocumentSource
    include VerboseLogging

    def initialize(exa: nil, adapter: nil, verbose: false)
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
      jurisdiction = meeting.office&.jurisdiction&.name || "San Francisco"
      date_str = meeting.starts_at&.strftime("%B %d, %Y") || meeting.title

      query = "#{jurisdiction} #{body_name} #{doc_type} #{date_str}"
      log "[ExaSource] Searching: #{query}"

      results = @exa.search(query: query, num_results: 5, category: "government",
                            start_date: (meeting.starts_at || 1.month.ago) - 7.days)
      results = @exa.search(query: query, num_results: 5) if results.empty?
      return nil if results.empty?

      pick_best_url(results, doc_type, body_name)
    rescue ExaService::Error => e
      log "[ExaSource] Search failed: #{e.message}"
      nil
    end

    def pick_best_url(results, doc_type, body_name)
      results_text = results.each_with_index.map do |r, i|
        "[#{i + 1}] #{r[:title]}\n    URL: #{r[:url]}\n    Date: #{r[:published_date]}"
      end.join("\n\n")

      response = @adapter.chat(
        messages: [{
          role: "user",
          content: <<~PROMPT
            I need the official #{doc_type} document for: #{body_name}
            #{results_text}
            Return ONLY the URL, or "NONE".
          PROMPT
        }],
        max_tokens: 256
      )

      url = response[:content].to_s.strip
      return nil if url == "NONE" || url.blank?

      url = url.match(%r{https?://[^\s"'<>]+})&.[](0)
      return nil unless url

      log "[ExaSource] Found: #{url}"
      url
    end
  end
end
