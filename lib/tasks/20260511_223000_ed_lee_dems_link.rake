# Updates the Ed Lee Democratic Club Organization's website_url to point at
# their June 2026 voter-guide page instead of the org homepage.
#
# Why: the /elections partner card links via org.website_url; the homepage
# doesn't surface their slate. The /june2026/ page does.
#
# Idempotent — re-runs are a no-op once the value matches.
#
# Usage:
#   bin/rails t20260511_223000_ed_lee_dems_link:run
#   bin/rails "t20260511_223000_ed_lee_dems_link:run[dry_run]"
#   fly ssh console -a garryslist -C 'bin/rails t20260511_223000_ed_lee_dems_link:run'

namespace :t20260511_223000_ed_lee_dems_link do
  ELD_SLUG        = "ed-lee-democratic-club"
  ELD_WEBSITE_URL = "https://www.edleedems.org/june2026/"

  desc "Update Ed Lee Dems website_url to June 2026 guide (idempotent)"
  task :run, [:mode] => :environment do |_, args|
    dry_run = args[:mode].to_s == "dry_run"
    puts "Ed Lee Dems website_url update#{' (DRY RUN)' if dry_run}"

    org = Organization.find_by(slug: ELD_SLUG)
    if org.nil?
      abort "  ! Organization slug=#{ELD_SLUG} not found"
    end

    if org.website_url == ELD_WEBSITE_URL
      puts "  ed-lee-democratic-club website_url already #{ELD_WEBSITE_URL} — no change."
    else
      old = org.website_url
      if dry_run
        puts "  (would update) website_url: #{old.inspect} → #{ELD_WEBSITE_URL.inspect}"
      else
        org.update!(website_url: ELD_WEBSITE_URL)
        puts "  updated website_url: #{old.inspect} → #{ELD_WEBSITE_URL.inspect}"
      end
    end
  end
end
