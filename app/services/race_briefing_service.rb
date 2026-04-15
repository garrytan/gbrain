# Generates AI race briefings for admin endorsement decision-making.
# Produces a race summary + org endorsement position grid.
#
# Data flow:
#   Race + candidacies + endorsements + Vote Smart data
#     → Sonnet (generate summary)
#     → Assemble org_positions grid from candidacy.endorsements
#     → Save to race.ai_briefing JSONB
#
# Usage:
#   RaceBriefingService.new(race: race).generate!
class RaceBriefingService
  SYSTEM_PROMPT_PATH = Rails.root.join("config/system_prompts/race_briefing.txt")

  def initialize(race:, verbose: false)
    @race = race
    @candidacies = race.candidacies.active.includes(:person)
    @verbose = verbose
  end

  def generate!
    result = generate_summary
    org_positions = build_org_positions_grid

    @race.update!(ai_briefing: {
      "summary" => result[:summary],
      "recommended_candidate" => result[:recommended_candidate],
      "endorsement_reasoning" => result[:endorsement_reasoning],
      "org_positions" => org_positions,
      "generated_at" => Time.current.iso8601
    })
  end

  private

  def generate_summary
    first = @candidacies.first
    if @candidacies.size <= 1 && (first&.bio || first&.person&.bio).blank?
      return {
        summary: "Uncontested race.",
        recommended_candidate: @candidacies.first&.person&.name,
        endorsement_reasoning: nil
      }
    end

    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET)

    context = build_context
    raise "Race briefing system prompt not found at #{SYSTEM_PROMPT_PATH}" unless SYSTEM_PROMPT_PATH.exist?
    system_prompt = File.read(SYSTEM_PROMPT_PATH)

    tool = {
      name: "race_briefing",
      description: "Generate a concise race briefing with a recommendation and endorsement reasoning.",
      input_schema: {
        type: "object",
        required: ["summary"],
        properties: {
          summary: {
            type: "string",
            description: "2-4 sentence race summary for the endorsement editor"
          },
          recommended_candidate: {
            type: ["string", "null"],
            description: "Full name of the single candidate you recommend, or null if no candidate clearly stands out"
          },
          endorsement_reasoning: {
            type: ["string", "null"],
            description: "3-4 sentence publishable endorsement reasoning in Garry Tan's voice. Reference specific evidence. Return null if recommended_candidate is null."
          }
        }
      }
    }

    response = adapter.chat(
      system: system_prompt,
      messages: [{ role: :user, content: context }],
      tools: [tool],
      tool_choice: { type: "tool", name: "race_briefing" },
      max_tokens: 2048
    )

    tool_use = response[:tool_use]&.first
    unless tool_use
      Rails.logger.warn("[RaceBriefingService] Sonnet did not return tool_use for #{@race.name}")
      return { summary: "Unable to generate summary.", recommended_candidate: nil, endorsement_reasoning: nil }
    end

    # Cap LLM-generated text at 2000 chars as a trust boundary. 3-4 sentences is
    # normally 400-800 chars; anything beyond 2000 is almost certainly a hallucination
    # or prompt-injection response. Truncating silently is better than flooding the DB
    # or breaking the admin UI layout with a multi-screen wall of text.
    {
      summary: tool_use[:input]["summary"]&.truncate(2000),
      recommended_candidate: tool_use[:input]["recommended_candidate"],
      endorsement_reasoning: tool_use[:input]["endorsement_reasoning"]&.truncate(2000)
    }
  end

  def build_context
    parts = []
    parts << "RACE: #{@race.name}"
    parts << "Election: #{@race.election.name} (#{@race.election.date})"
    parts << "Jurisdiction: #{@race.jurisdiction}"
    parts << ""

    @candidacies.each do |candidacy|
      person = candidacy.person
      parts << "CANDIDATE: #{person.name}"
      parts << "  Party: #{person.party}" if person.party.present?
      parts << "  Incumbent: Yes" if candidacy.is_incumbent?
      parts << "  Bio: #{candidacy.bio || person.bio}" if (candidacy.bio || person.bio).present?

      # Vote Smart ratings
      if candidacy.vote_smart_data.present? && candidacy.vote_smart_data["ratings"].present?
        ratings = candidacy.vote_smart_data["ratings"].map do |r|
          "#{r['sig_name']}: #{r['rating']}/100"
        end.join(", ")
        parts << "  Interest group ratings: #{ratings}"
      end

      # Policy positions
      if candidacy.policy_positions.present? && candidacy.policy_positions.any?
        positions = candidacy.policy_positions.map { |k, v| "#{k}: #{v}" }.join(", ")
        parts << "  Policy positions: #{positions}"
      end

      # External endorsements
      endorsements_array = candidacy.endorsements.is_a?(Array) ? candidacy.endorsements : []
      if endorsements_array.any?
        endorsement_list = endorsements_array.map do |e|
          "#{e['org_name']} (#{e['position']})"
        end.join(", ")
        parts << "  Endorsed by: #{endorsement_list}"
      end

      parts << ""
    end

    parts.join("\n")
  end

  # Assembles the org endorsement grid from candidacy.endorsements data.
  # This is pure data assembly, not AI.
  #
  # Returns array of:
  #   { org_name:, org_id:, position:, candidate_name: }
  def build_org_positions_grid
    # Only show orgs explicitly configured for endorsement tracking.
    # voter_guide_urls defaults to NULL; orgs we track have it set to [] or ["url", ...].
    # This distinguishes "explicitly tracked, no guide yet" from "not tracked at all."
    tracked_orgs = Organization.where.not(voter_guide_urls: nil).by_affinity.pluck(:id, :name)
    return [] if tracked_orgs.empty?

    grid = []

    tracked_orgs.each do |org_id, org_name|
      # Find if any candidacy in this race has an endorsement from this org
      endorsed_candidacy = @candidacies.detect do |c|
        c.endorsements&.any? { |e| e["org_id"] == org_id }
      end

      if endorsed_candidacy
        endorsement = endorsed_candidacy.endorsements.find { |e| e["org_id"] == org_id }
        grid << {
          "org_name" => org_name,
          "org_id" => org_id,
          "position" => endorsement["position"],
          "candidate_name" => endorsed_candidacy.person.name
        }
      else
        grid << {
          "org_name" => org_name,
          "org_id" => org_id,
          "position" => "no_position"
        }
      end
    end

    grid
  end
end
