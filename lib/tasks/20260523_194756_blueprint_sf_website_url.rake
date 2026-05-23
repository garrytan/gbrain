# Update Blueprint SF's website_url to point directly at the June 2026 voter
# guide. The /elections and /elections/methodology partner chips render
# `org.website_url` (with `source_url` as the per-endorsement override), and
# the existing https://www.sfblueprint.org/ landing page hides the guide
# behind nav, so partner clicks were missing the actual guide. Voter-guide
# URLs already include the same target in `voter_guide_urls`; this aligns the
# primary website link with that.
#
# Idempotent.
#
# Usage:
#   bin/rails t20260523_194756_blueprint_sf_website_url:run
#   fly ssh console -a garryslist -C 'bin/rails t20260523_194756_blueprint_sf_website_url:run'

namespace :t20260523_194756_blueprint_sf_website_url do
  NEW_URL = "https://www.sfblueprint.org/blog/blueprint-sfs-june-2026-voter-guide".freeze

  desc "Point Blueprint SF's website_url at the June 2026 voter guide (idempotent)"
  task run: :environment do
    org = Organization.find_by(slug: "blueprint-sf")
    abort "organization blueprint-sf not found" if org.nil?

    if org.website_url == NEW_URL
      puts "unchanged blueprint-sf website_url=#{org.website_url}"
    else
      puts "old: #{org.website_url.inspect}"
      org.update!(website_url: NEW_URL)
      puts "new: #{org.website_url.inspect}"
    end
  end
end
