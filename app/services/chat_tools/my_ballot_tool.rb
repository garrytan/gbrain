module ChatTools
  class MyBallotTool < BaseTool
    def self.name
      "get_my_ballot"
    end

    def self.description
      "Get the user's personalized ballot based on their location. Shows races and measures they can vote on, along with Garry's List recommendations."
    end

    def self.input_schema
      {
        type: "object",
        properties: {},
        required: []
      }
    end

    def call(_input)
      unless district_lookup
        return "I don't have your location on file. Please update your ZIP code in your profile to see your personalized ballot."
      end

      election = Election.current
      unless election
        return "No upcoming elections found in our database."
      end

      lines = []
      lines << "# Your Ballot: #{election.name}"
      lines << ""

      if district_lookup.sf?
        lines << "📍 San Francisco, Supervisor District #{district_lookup.supervisor_district}"
      elsif district_lookup.california?
        lines << "📍 California (ZIP: #{user.zip_code})"
      end
      lines << ""

      # Citywide/Statewide races
      citywide_races = election.races.where(district_type: [nil, "citywide", "statewide"])
      if citywide_races.any?
        lines << "## Citywide/Statewide Races"
        lines << ""
        citywide_races.each do |race|
          lines << format_race(race)
        end
        lines << ""
      end

      # District-specific races
      if district_lookup.sf?
        district_races = election.races.for_district("supervisor", district_lookup.supervisor_district)
        if district_races.any?
          lines << "## Your District Races"
          lines << ""
          district_races.each do |race|
            lines << format_race(race)
          end
          lines << ""
        end
      end

      # Ballot measures
      measures = election.ballot_measures.by_identifier
      if measures.any?
        lines << "## Ballot Measures"
        lines << ""
        measures.each do |measure|
          position = case measure.gl_position
                     when "yes" then "✅ YES"
                     when "no" then "❌ NO"
                     else "No position"
                     end
          lines << "**#{measure.identifier}: #{measure.title}**"
          lines << "Garry's List: #{position}"
          lines << "#{measure.plain_english_summary.truncate(200)}" if measure.plain_english_summary.present?
          lines << ""
        end
      end

      if election.registration_deadline
        lines << "---"
        lines << "📅 Registration deadline: #{election.registration_deadline.strftime('%B %d, %Y')}"
      end

      if election.early_voting_start
        lines << "🗳️ Early voting starts: #{election.early_voting_start.strftime('%B %d, %Y')}"
      end

      lines.join("\n")
    end

    private

    def format_race(race)
      lines = []
      lines << "### #{race}"

      endorsed = race.endorsed_candidate
      if endorsed
        lines << "**Garry's List endorses: #{endorsed.person.name}**"
        lines << endorsed.gl_reasoning.truncate(200) if endorsed.gl_reasoning.present?
      else
        lines << "No endorsement in this race"
      end

      other_candidacies = race.candidacies.includes(:person).where.not(id: endorsed&.id)
      if other_candidacies.any?
        lines << ""
        lines << "Other candidates: #{other_candidacies.sort_by { |c| c.person.name }.map { |c| c.person.name }.join(', ')}"
      end

      lines.join("\n")
    end
  end
end
