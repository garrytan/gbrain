# Creates (or updates) the NorCal Forward Iranian Diaspora Organization
# row so the partner appears in the /elections logo grid and methodology
# page. The seed-importer migrations have a history of no-op'ing on prod,
# so we write fields directly. Idempotent.
#
# Logo is self-hosted under public/partners/.
#
# Usage:
#   bin/rails t20260508_220737_norcal_forward_iranian_diaspora_org:run
#   bin/rails "t20260508_220737_norcal_forward_iranian_diaspora_org:run[dry_run]"
#   fly ssh console -a garryslist -C 'bin/rails t20260508_220737_norcal_forward_iranian_diaspora_org:run'

namespace :t20260508_220737_norcal_forward_iranian_diaspora_org do
  ATTRS = {
    name: "NorCal Forward Iranian Diaspora",
    group_type: "advocacy",
    logo_url: "/partners/norcal-forward-iranian-diaspora.jpg",
    website_url: "https://norcalforward.org/",
    accent_color: "#1E3A8A"
  }.freeze

  desc "Upsert NorCal Forward Iranian Diaspora Organization (idempotent)"
  task :run, [:mode] => :environment do |_, args|
    dry_run = args[:mode].to_s == "dry_run"
    slug = "norcal-forward-iranian-diaspora"

    org = Organization.find_or_initialize_by(slug: slug)
    org.assign_attributes(ATTRS)
    changes = org.changes
    new_record = org.new_record?

    if changes.empty?
      puts "#{slug} already at target — no changes."
    elsif dry_run
      puts "(DRY RUN) Would #{new_record ? 'create' : 'update'} #{slug}:"
      changes.each { |k, (old, new)| puts "  #{k}: #{old.inspect} → #{new.inspect}" }
    else
      org.save!
      puts "#{new_record ? 'Created' : 'Updated'} #{slug} id=#{org.id}:"
      changes.each { |k, (old, new)| puts "  #{k}: #{old.inspect} → #{new.inspect}" }
    end
  end
end
