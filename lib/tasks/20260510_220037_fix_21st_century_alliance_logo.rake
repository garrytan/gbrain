# Replaces the 21st Century Alliance logo with a self-hosted wide wordmark.
# The previous value pointed at Google's favicon service, which returned a
# 128px favicon with the wordmark cropped off ("21st CENTU... ALLIANC...").
# This switches the row to /partners/21st-century-alliance.jpg so the
# /elections grid can render the full logo via object-contain.
#
# Idempotent.
#
# Usage:
#   bin/rails t20260510_220037_fix_21st_century_alliance_logo:run
#   bin/rails "t20260510_220037_fix_21st_century_alliance_logo:run[dry_run]"
#   fly ssh console -a garryslist -C 'bin/rails t20260510_220037_fix_21st_century_alliance_logo:run'

namespace :t20260510_220037_fix_21st_century_alliance_logo do
  SLUG = "21st-century-alliance"
  NEW_LOGO = "/partners/21st-century-alliance.jpg".freeze

  desc "Point 21st Century Alliance at the self-hosted wide-wordmark logo"
  task :run, [:mode] => :environment do |_, args|
    dry_run = args[:mode].to_s == "dry_run"

    org = Organization.find_by(slug: SLUG)
    abort "Organization #{SLUG} not found" if org.nil?

    if org.logo_url == NEW_LOGO
      puts "#{SLUG} already at #{NEW_LOGO} — no changes."
      next
    end

    if dry_run
      puts "(DRY RUN) Would update #{SLUG} logo_url: #{org.logo_url.inspect} → #{NEW_LOGO.inspect}"
    else
      old = org.logo_url
      org.update!(logo_url: NEW_LOGO)
      puts "Updated #{SLUG} logo_url: #{old.inspect} → #{NEW_LOGO.inspect}"
    end
  end
end
