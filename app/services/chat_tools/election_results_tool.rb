module ChatTools
  class ElectionResultsTool < BaseTool
    def self.name
      "lookup_election_results"
    end

    def self.description
      "Look up historical election results. Use this to find out who won a past election, how many votes they got, and the margin of victory. Can search by candidate name, race name, or election year."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          candidate_name: {
            type: "string",
            description: "Search by candidate name (e.g., 'Matt Dorsey', 'Daniel Lurie')"
          },
          race: {
            type: "string",
            description: "Search by race name (e.g., 'Mayor', 'District 6', 'Supervisor')"
          },
          year: {
            type: "integer",
            description: "Filter by election year (e.g., 2022, 2024)"
          }
        }
      }
    end

    def call(input)
      candidate_name = input["candidate_name"] || input[:candidate_name]
      race_filter = input["race"] || input[:race]
      year = input["year"] || input[:year]

      # Build query based on inputs
      if candidate_name.present?
        lookup_by_candidate(candidate_name, year)
      elsif race_filter.present?
        lookup_by_race(race_filter, year)
      else
        "Please provide either a candidate name or race to search for."
      end
    rescue => e
      Rails.logger.error("ElectionResultsTool error: #{e.message}")
      "Error looking up election results. Please try again."
    end

    private

    def lookup_by_candidate(name, year = nil)
      # Find person by name
      people = Person.where("name ILIKE ?", "%#{ActiveRecord::Base.sanitize_sql_like(name)}%")

      if people.empty?
        return "No candidates found matching '#{name}'."
      end

      results = []
      people.each do |person|
        candidacies = person.candidacies.includes(:race, race: :election).order("elections.date DESC")
        candidacies = candidacies.joins(race: :election).where("EXTRACT(YEAR FROM elections.date) = ?", year) if year.present?

        next if candidacies.empty?

        results << build_candidate_history(person, candidacies)
      end

      if results.empty?
        "No election results found for '#{name}'#{year ? " in #{year}" : ""}."
      else
        results.join("\n\n---\n\n")
      end
    end

    def lookup_by_race(race_filter, year = nil)
      races = Race.joins(:election).includes(:candidacies, candidacies: :person, election: [])
      races = races.where("races.name ILIKE ?", "%#{ActiveRecord::Base.sanitize_sql_like(race_filter)}%")
      races = races.where("EXTRACT(YEAR FROM elections.date) = ?", year) if year.present?
      races = races.order("elections.date DESC").limit(5)

      if races.empty?
        return "No races found matching '#{race_filter}'#{year ? " in #{year}" : ""}."
      end

      races.map { |race| build_race_results(race) }.join("\n\n---\n\n")
    end

    def build_candidate_history(person, candidacies)
      lines = ["**#{person.name}** - Electoral History"]

      candidacies.each do |candidacy|
        race = candidacy.race
        election = race.election

        result_emoji = candidacy.won? ? "🏆" : ""

        line = "- #{election.date.year} #{race.name}: "
        if candidacy.final_votes.present?
          line += "#{number_with_delimiter(candidacy.final_votes)} votes (#{candidacy.final_pct}%)"
          line += " #{result_emoji}" if candidacy.won?
        elsif candidacy.withdrew
          line += "Withdrew"
        else
          line += "Results pending"
        end

        lines << line
      end

      lines.join("\n")
    end

    def build_race_results(race)
      election = race.election
      lines = ["**#{race.name}** - #{election.name} (#{election.date.strftime('%B %Y')})"]

      # Get candidacies ordered by votes
      candidacies = race.candidacies.includes(:person).order(final_votes: :desc)

      if candidacies.empty?
        lines << "No candidates on record"
        return lines.join("\n")
      end

      # Find winner
      winner = candidacies.find(&:won?) || candidacies.first

      candidacies.each do |candidacy|
        next if candidacy.withdrew && candidacy.final_votes.blank?

        person = candidacy.person
        is_winner = candidacy.won? || candidacy == winner

        prefix = is_winner ? "🏆 " : "   "
        incumbent = candidacy.is_incumbent ? " (incumbent)" : ""

        if candidacy.final_votes.present?
          lines << "#{prefix}#{person.name}#{incumbent}: #{number_with_delimiter(candidacy.final_votes)} votes (#{candidacy.final_pct}%)"
        elsif candidacy.withdrew
          lines << "#{prefix}#{person.name}: Withdrew"
        end
      end

      # Add margin if we have a clear winner and runner-up
      if candidacies.size >= 2 && candidacies[0].final_votes.present? && candidacies[1].final_votes.present?
        margin = candidacies[0].final_votes - candidacies[1].final_votes
        margin_pct = (candidacies[0].final_pct - candidacies[1].final_pct).round(2)
        lines << ""
        lines << "Margin: #{number_with_delimiter(margin)} votes (#{margin_pct} points)"
      end

      lines.join("\n")
    end

    def number_with_delimiter(number)
      return number.to_s if number.nil?
      number.to_s.reverse.gsub(/(\d{3})(?=\d)/, '\\1,').reverse
    end
  end
end
