# Adds Govern For California (GFC) as a voter-guide endorser org and writes
# their June 2026 California Primary (election_id=136) endorsements.
#
# Self-contained, idempotent, deletable — same convention as the other
# endorsement rakes. Creates the Organization if missing (seed migrations
# have a history of no-op'ing on prod), then upserts each named endorsement
# with a row lock so we never clobber other orgs' entries on the same
# candidacy.
#
# Logo is self-hosted at public/partners/govern-for-california.jpg.
#
# Usage:
#   bin/rails t20260510_195019_govern_for_california_endorsements:run
#   bin/rails "t20260510_195019_govern_for_california_endorsements:run[dry_run]"
#   fly ssh console -a garryslist -C 'bin/rails t20260510_195019_govern_for_california_endorsements:run'

namespace :t20260510_195019_govern_for_california_endorsements do
  ELECTION_NAME = "June 2026 California Primary"
  ORG_SLUG      = "govern-for-california"
  SOURCE_URL    = "https://www.governforcalifornia.org/".freeze

  ORG_ATTRS = {
    name: "Govern For California",
    group_type: "advocacy",
    logo_url: "/partners/govern-for-california.jpg",
    website_url: "https://www.governforcalifornia.org/",
    accent_color: "#F5B742"
  }.freeze

  CANDIDATE_POSITIONS = %w[endorsed co-endorsed recommended supported opposed not-recommended].freeze

  # [person_slug, position]
  ENDORSEMENTS = [
    ["matt-mahan",     "endorsed"], # Governor
    ["patrick-wolff",  "endorsed"]  # Insurance Commissioner
  ].freeze

  desc "Upsert Govern For California org + June 2026 endorsements (idempotent)"
  task :run, [:mode] => :environment do |_, args|
    dry_run = args[:mode].to_s == "dry_run"

    election = Election.find_by(name: ELECTION_NAME)
    abort "election '#{ELECTION_NAME}' not found" if election.nil?

    org = upsert_org!(dry_run: dry_run)
    puts "GFC endorsements#{' (DRY RUN)' if dry_run}"
    puts "election=#{election.id} (#{election.name})  org=#{org.slug}#id#{org.id || '(new)'}"

    counts = Hash.new(0)

    puts "\n── ENDORSEMENTS ──"
    ENDORSEMENTS.each do |slug, position|
      unless CANDIDATE_POSITIONS.include?(position)
        puts "  ! #{slug.ljust(28)} unknown position '#{position}'"
        counts[:errors] += 1
        next
      end

      cand = election.candidacies.joins(:person).where("people.slug = ?", slug).first
      if cand.nil?
        puts "  ? #{slug.ljust(28)} SKIPPED — no candidacy in election #{election.id}"
        counts[:skipped] += 1
        next
      end

      entry = {
        "org_id"     => org.id,
        "org_name"   => org.name,
        "position"   => position,
        "source_url" => SOURCE_URL
      }

      if dry_run
        existing = Array(cand.endorsements).find { |x| x["org_id"] == org.id }
        change = existing.nil? ? "(new)" : "(was #{existing['position']})"
        puts "  (would write) #{slug.ljust(28)} #{position} #{change}"
      else
        cand.with_lock do
          others = Array(cand.endorsements).reject { |x| x["org_id"] == org.id }
          cand.update!(endorsements: others + [entry])
        end
        puts "  wrote        #{slug.ljust(28)} #{position}"
      end
      counts[:written] += 1
    end

    puts "\nTotals: #{counts.inspect}"
  end

  def upsert_org!(dry_run:)
    org = Organization.find_or_initialize_by(slug: ORG_SLUG)
    org.assign_attributes(ORG_ATTRS)
    changes = org.changes
    new_record = org.new_record?

    if changes.empty?
      puts "org #{ORG_SLUG} already at target — no changes."
    elsif dry_run
      puts "(DRY RUN) Would #{new_record ? 'create' : 'update'} #{ORG_SLUG}:"
      changes.each { |k, (old, new)| puts "  #{k}: #{old.inspect} → #{new.inspect}" }
    else
      org.save!
      puts "#{new_record ? 'Created' : 'Updated'} #{ORG_SLUG} id=#{org.id}:"
      changes.each { |k, (old, new)| puts "  #{k}: #{old.inspect} → #{new.inspect}" }
    end

    org
  end
end
