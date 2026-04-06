# Proposes setting up meeting tracking for a government body.
# Creates a PendingToolAction (no write) — admin must click Confirm to create the Office.
#
# This is a confirmation_required? tool: the LLM can call it, but it only
# saves a proposal. The actual Office creation happens via PendingToolActionsController
# when the admin clicks the server-rendered Confirm button.
#
module ChatTools
  class ProposeMeetingTrackingTool < BaseTool
    def self.name = "propose_meeting_tracking"
    def self.confirmation_required? = true

    def self.description
      "Set up tracking for a government body's meetings. Searches the web to find " \
      "meeting schedules, agenda sources, and transcript platforms. The admin must " \
      "confirm the proposed changes before anything is created."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          body_name: {
            type: "string",
            description: "Name of the government body (e.g., 'Planning Commission', 'Board of Supervisors', 'City Council')"
          },
          jurisdiction: {
            type: "string",
            description: "City or county name (e.g., 'San Francisco', 'Santa Monica', 'Los Angeles')"
          }
        },
        required: %w[body_name jurisdiction]
      }
    end

    def call(input)
      return "This tool is only available to admin users." unless user.admin?

      body_name = input["body_name"].to_s.strip
      jurisdiction_name = input["jurisdiction"].to_s.strip

      return "Please provide a body name." if body_name.blank?
      return "Please provide a jurisdiction." if jurisdiction_name.blank?

      # Check if Office already exists
      slug = "#{jurisdiction_name}-#{body_name}".parameterize
      if Office.exists?(slug: slug)
        return "Office '#{body_name}' in #{jurisdiction_name} already exists (slug: #{slug}). No action needed."
      end

      # Guard early — conversation must exist before spending API budget
      return "No active chat conversation found." unless conversation

      # Search for meeting info to populate ingestion sources
      transcript_sources = search_for_transcript_sources(body_name, jurisdiction_name)

      # Build the proposal
      proposal_data = {
        office_title: body_name,
        jurisdiction_name: jurisdiction_name,
        slug: slug,
        level: "municipal",
        meeting_ingestion_sources: transcript_sources
      }

      preview_data = {
        summary: build_summary(body_name, jurisdiction_name, slug, transcript_sources),
        changes: build_changes(body_name, jurisdiction_name, slug, transcript_sources)
      }

      # Create the pending action (no write to Office/Jurisdiction yet)
      PendingToolAction.create!(
        chat_conversation: conversation,
        user: user,
        tool_name: "meeting_tracking",
        proposal_data: proposal_data,
        preview_data: preview_data,
        expires_at: 1.hour.from_now
      )
    end

    private

    def search_for_transcript_sources(body_name, jurisdiction_name)
      exa = ExaService.new
      results = exa.search(
        query: "#{jurisdiction_name} #{body_name} meeting video recording transcript granicus",
        num_results: 5
      )

      # Look for Granicus URLs in search results
      granicus_url = results.find { |r| r[:url]&.include?("granicus.com") }
      if granicus_url
        # Extract view_id from Granicus URL
        view_id_match = granicus_url[:url].match(/view_id=(\d+)/)
        base_url_match = granicus_url[:url].match(%r{(https?://[^/]+\.granicus\.com)})

        sources = { "transcript" => { "type" => "granicus" } }
        sources["transcript"]["view_id"] = view_id_match[1].to_i if view_id_match
        sources["transcript"]["base_url"] = base_url_match[1] if base_url_match
        return sources
      end

      {} # No transcript source found — will use web search discovery
    rescue ExaService::Error => e
      Rails.logger.warn("[ProposeMeetingTrackingTool] Exa search failed: #{e.message}")
      {}
    end

    def build_summary(body_name, jurisdiction_name, slug, transcript_sources)
      lines = []
      lines << "Create Office: #{body_name} (#{jurisdiction_name})"
      lines << "Slug: #{slug}"

      if transcript_sources.any?
        config = transcript_sources["transcript"]
        lines << "Transcript source: Granicus (view_id: #{config['view_id']})" if config&.dig("view_id")
      else
        lines << "Transcript source: none found (will use web search discovery for each meeting)"
      end

      lines.join("\n")
    end

    def build_changes(body_name, jurisdiction_name, slug, transcript_sources)
      [
        {
          "action" => "FIND_OR_CREATE",
          "table" => "jurisdictions",
          "fields" => { "name" => jurisdiction_name, "jurisdiction_type" => "municipal" }
        },
        {
          "action" => "CREATE",
          "table" => "offices",
          "fields" => {
            "title" => body_name,
            "slug" => slug,
            "jurisdiction" => jurisdiction_name,
            "level" => "municipal",
            "meeting_ingestion_sources" => transcript_sources.any? ? transcript_sources.to_json : "(empty — will use discovery)"
          }
        }
      ]
    end
  end
end
