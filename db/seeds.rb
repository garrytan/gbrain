# Create admin user
admin = User.find_or_create_by!(email_address: "admin@garryslist.org") do |user|
  user.name = "Admin"
  user.password = "password123"
  user.admin = true
end
puts "Admin user created: admin@garryslist.org / password123"

User.find_or_create_by!(email_address: "sanjana@garryslist.org") do |user|
  user.name = "Sanjana Friedman"
  user.password = "C0mmonS3nse1776"
  user.admin = true
end
puts "Admin user created: sanjana@garryslist.org"

# Create a sample team member
if TeamMember.count == 0
  TeamMember.create!(
    name: "Garry Tan",
    title: "Founder",
    bio: "Civic engagement advocate and community builder.",
    display_order: 1
  )
  puts "Sample team member created"
end

# Load jurisdictions (required by districts:import_all)
puts "\n=== Loading Jurisdictions ==="
load Rails.root.join("db/seeds/jurisdictions.rb")

# Load channels
puts "\n=== Loading Channels ==="
load Rails.root.join("db/seeds/channels.rb")

# Load publications for crawling
puts "\n=== Loading Publications ==="
load Rails.root.join("db/seeds/publications.rb")

# Organizations seeding is intentionally manual — endorsement orgs (GrowSF, SPUR,
# CA YIMBY, etc.) carry hand-curated affinity scores, mission statements, and
# url_patterns that an unattended `db:seed` should not overwrite. Run explicitly
# when you want to refresh the catalogue:
#
#   bin/rails runner db/seeds/organizations.rb
#
# puts "\n=== Loading Organizations ==="
# org_seed = Rails.root.join("db/seeds/organizations.rb")
# load org_seed if File.exist?(org_seed)

# Load Garry Tan user
puts "\n=== Loading Garry Tan User ==="
load Rails.root.join("db/seeds/garry_tan_user.rb")

# Load X accounts
puts "\n=== Loading X Accounts ==="
x_accounts_seed = Rails.root.join("db/seeds/x_accounts.rb")
load x_accounts_seed if File.exist?(x_accounts_seed)

puts "\n=== Seeding Complete ==="
puts "Channels: #{Channel.count}"
puts "Publications: #{Publication.count}"
puts "Organizations: #{Organization.count}"
puts "X Accounts: #{XAccount.count}"

# Note: Run these commands manually after seeding:
# rails districts:import_all       # Import district boundaries
# rails publications:sync_all      # Crawl all publications (uses Firecrawl API credits)
# rails x:sync_all                 # Sync all X accounts (uses X API)
