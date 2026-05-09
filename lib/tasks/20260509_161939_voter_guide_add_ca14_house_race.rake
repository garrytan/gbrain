# Adds the U.S. House — California 14th Congressional District race to
# the June 2026 California Primary (election 136). Eric Swalwell vacated
# CA-14 to run for Governor (he's already in this election as a Governor
# candidacy), leaving the seat open. 9 candidates filed for the regular
# June 2 primary.
#
# Race shape mirrors the existing CA-11 / CA-15 / etc. House races:
#   name         "U.S. House — California 14th Congressional District"
#   slug         "us-house-california-14th-congressional-district"
#   jurisdiction "California"
#   ocd_id       "ocd-division/country:us/state:ca/cd:14"
#   status       "upcoming"
#   race_type    "general"
#   verified     true
#
# Idempotent: re-runs find_or_create existing Person + Candidacy rows.
# Each name has a stable derived slug; if a Person with the same slug
# already exists they're reused. Candidacies are keyed by (race, person).
#
# Sources:
#   https://ballotpedia.org/California's_14th_Congressional_District_election,_2026
#   https://www.kqed.org/voterguide/alameda/congress-14th-district
#
# Usage:
#   bin/rails t20260509_161939_voter_guide_add_ca14_house_race:run
#   bin/rails "t20260509_161939_voter_guide_add_ca14_house_race:run[dry_run]"
#   fly ssh console -a garryslist -C 'bin/rails t20260509_161939_voter_guide_add_ca14_house_race:run'

namespace :t20260509_161939_voter_guide_add_ca14_house_race do
  ELECTION_ID = 136

  RACE_ATTRS = {
    name: "U.S. House — California 14th Congressional District",
    slug: "us-house-california-14th-congressional-district",
    jurisdiction: "California",
    ocd_id: "ocd-division/country:us/state:ca/cd:14",
    status: "upcoming",
    race_type: "general",
    verified: true,
    summary: "Open seat — Eric Swalwell vacated CA-14 to run for Governor of California in the same June 2 primary. Nine candidates filed for the regular primary covering eastern Alameda County (Pleasanton, Dublin, Livermore, Hayward, Castro Valley, San Leandro). State Sen. Aisha Wahab and Hayward Mayor Melissa Hernandez are widely covered as the most established Democratic candidates."
  }.freeze

  # name, party (must match Person::PARTIES), role_title, bio
  CANDIDATES = [
    ["Aisha Wahab", "democrat", "California State Senator (SD-10)",
      "California State Senator since 2022 representing SD-10 (Hayward, Fremont, San Leandro, Union City, Newark, Sunol). First Afghan-American and first Muslim woman elected to the California State Senate. Former Hayward City Council member (2018–2022). Background in technology and finance."],
    ["Melissa Hernandez", "democrat", "Mayor of Hayward",
      "Mayor of Hayward since 2022; previously a Hayward City Council member. Background in healthcare services administration. Running as the most established local-government Democratic candidate alongside State Sen. Wahab."],
    ["Victor Aguilar Jr.", "democrat", "Executive Director, Consumer Federation of California; San Leandro City Council",
      "San Leandro City Council member since 2018. Executive Director of the Consumer Federation of California, advocating on consumer protection, financial services, and utility regulation. Local progressive Democrat."],
    ["Matt Ortega", "democrat", "Graphic designer; former digital communications director, Hillary Clinton 2016",
      "Graphic designer and businessman. Served as digital communications director for Hillary Clinton's 2016 presidential campaign. Running his first congressional bid on a national-Democratic, digital-organizing background."],
    ["Carin Elam", "democrat", "Businesswoman",
      "Businesswoman from the East Bay running her first congressional campaign as a Democrat in the open primary."],
    ["Rakhi Israni Singh", "democrat", "Educator",
      "Educator running her first campaign for federal office; competing in a crowded nine-way primary for the open seat."],
    ["Wendy Huang", "republican", "Real estate investor",
      "Real estate investor running as a Republican in the open jungle primary. CA-14 leans heavily Democratic; the top-two general will most likely advance two Democrats."],
    ["Dena Maldonado", "republican", "Business owner",
      "Business owner running as the second Republican in the open primary."],
    ["Suzanne Chenault", "no_party_preference", "Attorney",
      "Attorney running as the only No Party Preference candidate in the open primary."]
  ].freeze

  desc "Add CA-14 (Swalwell's vacated seat) + its 9 primary candidates to election 136"
  task :run, [:mode] => :environment do |_, args|
    dry_run = args[:mode].to_s == "dry_run"

    election = Election.find_by(id: ELECTION_ID)
    abort "election #{ELECTION_ID} not found" if election.nil?

    puts "CA-14 add#{' (DRY RUN)' if dry_run}"
    puts "election=#{election.id} (#{election.name})"

    counts = Hash.new(0)

    ActiveRecord::Base.transaction do
      # ── Race ─────────────────────────────────────────────────────────
      race = election.races.find_or_initialize_by(slug: RACE_ATTRS[:slug])
      race.assign_attributes(RACE_ATTRS)
      race_was_new = race.new_record?
      if dry_run
        if race.changed?
          puts "  (would #{race_was_new ? 'create' : 'update'} race) #{RACE_ATTRS[:slug]}"
          counts[race_was_new ? :race_created : :race_updated] += 1
        else
          puts "  race already at target — no changes."
        end
      else
        race.save! if race.changed?
        if race_was_new
          puts "  created race id=#{race.id} #{race.name}"
          counts[:race_created] += 1
        elsif race.previous_changes.present?
          puts "  updated race id=#{race.id} (was #{race.id_was || race.id})"
          counts[:race_updated] += 1
        else
          puts "  race id=#{race.id} unchanged."
        end
      end

      # ── Candidates ──────────────────────────────────────────────────
      CANDIDATES.each do |name, party, role_title, bio|
        unless Person::PARTIES.include?(party)
          puts "  ! #{name.ljust(28)} unknown party '#{party}'"
          counts[:errors] += 1
          next
        end

        slug = name.downcase.tr(".", "").gsub(/[^a-z0-9]+/, "-").gsub(/-+/, "-").gsub(/^-|-$/, "")
        person = Person.find_or_initialize_by(slug: slug)
        person_was_new = person.new_record?
        person.assign_attributes(name: name, party: party)

        cand = race.persisted? ? race.candidacies.where(person_id: person.id).first : nil

        if dry_run
          if person_was_new
            puts "  (would create person + candidacy) #{name.ljust(28)} party=#{party} role=#{role_title}"
            counts[:person_created] += 1
            counts[:candidacy_created] += 1
          elsif cand
            puts "  #{name.ljust(28)} already in race — no changes."
            counts[:candidacy_unchanged] += 1
          else
            puts "  (would create candidacy for existing person) #{name.ljust(28)}"
            counts[:candidacy_created] += 1
          end
          next
        end

        person.save! if person.changed? || person_was_new
        counts[:person_created] += 1 if person_was_new

        cand = race.candidacies.find_or_initialize_by(person_id: person.id)
        cand_was_new = cand.new_record?
        cand.assign_attributes(
          party: party,
          role_title: role_title,
          bio: bio,
          is_incumbent: false,
          is_write_in: false,
          withdrew: false,
          endorsements: cand.endorsements.presence || []
        )
        cand.save! if cand.changed? || cand_was_new

        if cand_was_new
          puts "  created candidacy #{name.ljust(28)} → #{race.name[0..40]}"
          counts[:candidacy_created] += 1
        else
          puts "  updated candidacy #{name.ljust(28)} (#{cand.previous_changes.present? ? 'changed' : 'unchanged'})"
          counts[:candidacy_updated] += 1
        end
      end

      raise ActiveRecord::Rollback if dry_run
    end

    puts "\nTotals: #{counts.inspect}"
  end
end
