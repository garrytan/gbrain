namespace :endorsements do
  desc "Add GL endorsement to a candidacy"
  task :add, [:person_name, :race_name, :election_date, :status, :reasoning] => :environment do |t, args|
    unless args[:person_name] && args[:race_name] && args[:election_date] && args[:status]
      puts "Usage: rails endorsements:add[person_name,race_name,election_date,status,reasoning]"
      puts "Status: endorsed, not_endorsed, no_position"
      puts "Example: rails endorsements:add['Daniel Lurie','Mayor','2024-11-05','endorsed','He brings fresh perspective...']"
      exit 1
    end

    election = Election.find_by!("date = ?", Date.parse(args[:election_date]))
    race = election.races.find_by!("name LIKE ?", "%#{args[:race_name]}%")
    person = Person.find_by!(name: args[:person_name])
    candidacy = Candidacy.find_by!(race: race, person: person)

    candidacy.update!(
      gl_endorsement: args[:status].to_sym,
      gl_reasoning: args[:reasoning]
    )

    puts "Endorsement added:"
    puts "  Candidate: #{person.name}"
    puts "  Race: #{race.name}"
    puts "  Election: #{election.name}"
    puts "  Status: #{candidacy.gl_endorsement}"
  end

  desc "List all endorsements"
  task list: :environment do
    puts "=== Garry's List Endorsements ==="
    puts ""

    Election.order(date: :desc).each do |election|
      endorsed = Candidacy.joins(:race)
                          .where(races: { election: election })
                          .where(gl_endorsement: :endorsed)
                          .includes(:person, :race)

      next if endorsed.empty?

      puts "#{election.name}"
      puts "-" * election.name.length

      endorsed.each do |c|
        puts "  ✓ #{c.person.name} - #{c.race.name}"
        puts "    #{c.gl_reasoning.truncate(100)}" if c.gl_reasoning.present?
      end
      puts ""
    end
  end

  desc "List all endorsements for an election"
  task :list_election, [:date] => :environment do |t, args|
    unless args[:date]
      puts "Usage: rails endorsements:list_election[2024-11-05]"
      exit 1
    end

    election = Election.find_by!("date = ?", Date.parse(args[:date]))
    puts "=== #{election.name} Endorsements ==="
    puts ""

    # Races
    puts "RACES:"
    election.races.includes(:candidacies, candidacies: :person).order(:name).each do |race|
      puts "\n#{race.name}:"

      race.candidacies.order(:gl_endorsement).each do |c|
        status = case c.gl_endorsement
                 when "endorsed" then "✓ ENDORSED"
                 when "not_endorsed" then "✗ NOT ENDORSED"
                 else "- No Position"
        end
        incumbent = c.is_incumbent? ? " (incumbent)" : ""
        puts "  #{status}: #{c.person.name}#{incumbent}"
      end
    end

    # Ballot measures
    puts "\nBALLOT MEASURES:"
    election.ballot_measures.by_identifier.each do |m|
      position = case m.gl_position
                 when "yes" then "YES"
                 when "no" then "NO"
                 else "No Position"
      end
      puts "  #{m.identifier}: #{m.title} → #{position}"
    end
  end

  desc "Add GL position on ballot measure"
  task :measure, [:election_date, :identifier, :position, :reasoning] => :environment do |t, args|
    unless args[:election_date] && args[:identifier] && args[:position]
      puts "Usage: rails endorsements:measure[2024-11-05,Prop A,yes,reasoning]"
      puts "Position: yes, no, no_position"
      exit 1
    end

    election = Election.find_by!("date = ?", Date.parse(args[:election_date]))
    measure = election.ballot_measures.find_by!(identifier: args[:identifier])

    measure.update!(
      gl_position: args[:position].to_sym,
      gl_reasoning: args[:reasoning]
    )

    puts "Position updated:"
    puts "  Measure: #{measure.identifier} - #{measure.title}"
    puts "  Position: #{measure.gl_position_label}"
  end

  desc "Export endorsements as JSON"
  task export: :environment do
    data = {
      exported_at: Time.current,
      elections: []
    }

    Election.order(date: :desc).each do |election|
      election_data = {
        name: election.name,
        date: election.date,
        races: [],
        ballot_measures: []
      }

      election.races.each do |race|
        race_data = {
          name: race.name,
          candidates: race.candidacies.map do |c|
            {
              name: c.person.name,
              party: c.person.party,
              incumbent: c.is_incumbent?,
              gl_endorsement: c.gl_endorsement,
              gl_reasoning: c.gl_reasoning,
              final_pct: c.final_pct
            }
          end
        }
        election_data[:races] << race_data
      end

      election.ballot_measures.each do |m|
        election_data[:ballot_measures] << {
          identifier: m.identifier,
          title: m.title,
          gl_position: m.gl_position,
          gl_reasoning: m.gl_reasoning,
          result: m.result,
          yes_pct: m.yes_pct
        }
      end

      data[:elections] << election_data
    end

    puts JSON.pretty_generate(data)
  end

  desc "Import endorsements from JSON file"
  task :import, [:file_path] => :environment do |t, args|
    unless args[:file_path] && File.exist?(args[:file_path])
      puts "Usage: rails endorsements:import[/path/to/endorsements.json]"
      exit 1
    end

    data = JSON.parse(File.read(args[:file_path]))

    data["elections"].each do |election_data|
      election = Election.find_by(date: Date.parse(election_data["date"]))
      next unless election

      puts "Processing #{election.name}..."

      election_data["races"]&.each do |race_data|
        race = election.races.find_by("name LIKE ?", "%#{race_data['name']}%")
        next unless race

        race_data["candidates"]&.each do |candidate_data|
          person = Person.find_by(name: candidate_data["name"])
          next unless person

          candidacy = Candidacy.find_by(race: race, person: person)
          next unless candidacy

          if candidate_data["gl_endorsement"].present?
            candidacy.update!(
              gl_endorsement: candidate_data["gl_endorsement"],
              gl_reasoning: candidate_data["gl_reasoning"]
            )
            puts "  Updated: #{person.name}"
          end
        end
      end

      election_data["ballot_measures"]&.each do |measure_data|
        measure = election.ballot_measures.find_by(identifier: measure_data["identifier"])
        next unless measure

        if measure_data["gl_position"].present?
          measure.update!(
            gl_position: measure_data["gl_position"],
            gl_reasoning: measure_data["gl_reasoning"]
          )
          puts "  Updated: #{measure.identifier}"
        end
      end
    end

    puts "Import complete!"
  end

  desc "Migrate legacy Candidate data to Person + Candidacy"
  task migrate_legacy: :environment do
    puts "Migrating legacy Candidate data..."
    ElectionImportService.migrate_legacy_candidates
    puts "Done!"
  end
end
