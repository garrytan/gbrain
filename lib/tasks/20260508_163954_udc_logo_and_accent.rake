# Sets logo_url + website_url + accent_color directly on the United
# Democratic Club and Abundance Network Organization rows. Logos are
# self-hosted under public/partners/ (the Google favicon proxy resolved
# to a generic Wix planet for UDC, and Abundance Network's favicon
# isn't recognizable at chip size — both orgs supplied real artwork).
#
# Per CLAUDE.md, this is thin orchestration: per org, assign three
# fields, save! if changed. Idempotent.
#
# Usage:
#   bin/rails t20260508_163954_udc_logo_and_accent:run
#   bin/rails "t20260508_163954_udc_logo_and_accent:run[dry_run]"
#   fly ssh console -a garryslist -C 'bin/rails t20260508_163954_udc_logo_and_accent:run'

namespace :t20260508_163954_udc_logo_and_accent do
  TARGETS = {
    "united-democratic-club" => {
      logo_url: "/partners/united-democratic-club.jpg",
      website_url: "https://www.uniteddems.org/endorsements",
      accent_color: "#1D4ED8"
    },
    "abundance-network" => {
      logo_url: "/partners/abundance-network.jpeg",
      website_url: "https://abundancenetwork.org/",
      accent_color: "#7B61FF"
    }
  }.freeze

  desc "Set UDC + Abundance Network Organization logo_url/website_url/accent_color (idempotent)"
  task :run, [:mode] => :environment do |_, args|
    dry_run = args[:mode].to_s == "dry_run"

    TARGETS.each do |slug, attrs|
      org = Organization.find_by(slug: slug)
      if org.nil?
        puts "! no Organization with slug=#{slug} — skipped"
        next
      end

      org.assign_attributes(attrs)
      changes = org.changes

      if changes.empty?
        puts "#{slug.ljust(28)} already at target — no changes."
      elsif dry_run
        puts "(DRY RUN) Would update #{slug} id=#{org.id}:"
        changes.each { |k, (old, new)| puts "  #{k}: #{old.inspect} → #{new.inspect}" }
      else
        org.save!
        puts "Updated #{slug.ljust(28)} id=#{org.id}:"
        changes.each { |k, (old, new)| puts "  #{k}: #{old.inspect} → #{new.inspect}" }
      end
    end
  end
end
