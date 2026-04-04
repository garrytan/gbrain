module ChatTools
  class ElectionDiscoveryTool < BaseTool
    VALID_ACTIONS = %w[scan pending approve reject].freeze

    def self.name
      "election_discovery"
    end

    def self.description
      "Manage election data discovery. ADMIN ONLY. " \
        "Actions: scan (trigger discovery), pending (show pending items), " \
        "approve (approve race/measure by ID or all for an election), " \
        "reject (delete race/measure by ID)."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          action: {
            type: "string",
            description: "One of: #{VALID_ACTIONS.join(', ')}",
            enum: VALID_ACTIONS
          },
          type: {
            type: "string",
            description: "Record type: race or measure (for approve/reject)",
            enum: %w[race measure]
          },
          id: {
            type: "integer",
            description: "Record ID (for approve/reject). Use 'all' with election_id to approve all."
          },
          election_id: {
            type: "integer",
            description: "Election ID (for approve all pending)"
          }
        },
        required: ["action"]
      }
    end

    def call(input)
      return "This tool is only available to admin users." unless user.admin? && user.blocked_at.nil?

      action = (input["action"] || input[:action]).to_s.strip.downcase
      unless VALID_ACTIONS.include?(action)
        return "Error: Invalid action '#{action}'. Valid actions: #{VALID_ACTIONS.join(', ')}"
      end

      send("action_#{action}", input)
    rescue => e
      Rails.logger.error("[ElectionDiscoveryTool] user=#{user.id} error=#{e.class}: #{e.message}")
      "Error: #{e.message}"
    end

    private

    def action_scan(_input)
      ElectionDiscoveryJob.perform_later
      "Discovery scan started. Results will be emailed to admins when complete."
    end

    def action_pending(_input)
      pending_races = Race.pending_review.includes(:election, :office).limit(20)
      pending_measures = BallotMeasure.pending_review.includes(:election).limit(20)

      parts = ["## Pending Review\n"]

      if pending_races.any?
        parts << "### Races (#{Race.pending_review.count} total)"
        pending_races.each do |race|
          sources = race.data_sources.keys.join(", ")
          parts << "- **#{race}** (ID: #{race.id}, election: #{race.election.name}) [#{sources}]"
        end
      else
        parts << "No pending races."
      end

      if pending_measures.any?
        parts << "\n### Measures (#{BallotMeasure.pending_review.count} total)"
        pending_measures.each do |measure|
          sources = measure.data_sources.keys.join(", ")
          parts << "- **#{measure.identifier}: #{measure.title}** (ID: #{measure.id}, election: #{measure.election.name}) [#{sources}]"
        end
      else
        parts << "\nNo pending measures."
      end

      parts.join("\n")
    end

    def action_approve(input)
      election_id = input["election_id"] || input[:election_id]
      record_id = input["id"] || input[:id]
      type = (input["type"] || input[:type]).to_s

      if election_id && record_id.nil?
        election = Election.find(election_id)
        race_count = election.races.pending_review.update_all(verified: true)
        measure_count = election.ballot_measures.pending_review.update_all(verified: true)
        ElectionEnrichmentJob.perform_later(election.id, "all") if race_count > 0
        return "Approved #{race_count} races and #{measure_count} measures for #{election.name}."
      end

      case type
      when "race"
        race = Race.find(record_id)
        race.update!(verified: true)
        "Approved race: #{race}"
      when "measure"
        measure = BallotMeasure.find(record_id)
        measure.update!(verified: true)
        "Approved measure: #{measure.identifier}: #{measure.title}"
      else
        "Error: specify type ('race' or 'measure') and id, or election_id to approve all."
      end
    end

    def action_reject(input)
      record_id = input["id"] || input[:id]
      type = (input["type"] || input[:type]).to_s

      return "Error: specify type ('race' or 'measure') and id." unless record_id && type.present?

      case type
      when "race"
        race = Race.find(record_id)
        name = race.to_s
        race.destroy!
        "Rejected and deleted race: #{name}"
      when "measure"
        measure = BallotMeasure.find(record_id)
        identifier = measure.identifier
        measure.destroy!
        "Rejected and deleted measure: #{identifier}"
      else
        "Error: type must be 'race' or 'measure'."
      end
    end
  end
end
