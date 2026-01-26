# Create admin user
admin = User.find_or_create_by!(email_address: "admin@garryslist.org") do |user|
  user.name = "Admin"
  user.password = "password123"
  user.admin = true
  user.verification_status = "verified"
end
puts "Admin user created: admin@garryslist.org / password123"

# Load elections reference data (jurisdictions and offices)
puts "\n=== Loading Elections Reference Data ==="
load Rails.root.join("db/seeds/elections_reference.rb")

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

# Load election data using new seed files
puts "\n=== Loading Election Data ==="

if Election.count == 0
  # Load historical and upcoming elections in order
  %w[elections_2020 elections_2022 elections_2024 elections_2026].each do |seed_file|
    seed_path = Rails.root.join("db/seeds/#{seed_file}.rb")
    if File.exist?(seed_path)
      puts "\nLoading #{seed_file}..."
      load seed_path
    end
  end
else
  puts "Election data already exists, skipping..."
end

# Load channels (required by ChannelClassificationService)
puts "\n=== Loading Channels ==="
load Rails.root.join("db/seeds/channels.rb")

# Load publications for crawling
puts "\n=== Loading Publications ==="
load Rails.root.join("db/seeds/publications.rb")

# Load organizations
puts "\n=== Loading Organizations ==="
org_seed = Rails.root.join("db/seeds/organizations.rb")
load org_seed if File.exist?(org_seed)

# Load Garry Tan user
puts "\n=== Loading Garry Tan User ==="
load Rails.root.join("db/seeds/garry_tan_user.rb")

# Load X accounts
puts "\n=== Loading X Accounts ==="
x_accounts_seed = Rails.root.join("db/seeds/x_accounts.rb")
load x_accounts_seed if File.exist?(x_accounts_seed)

# Load news publications
puts "\n=== Loading News Publications ==="
news_pubs_seed = Rails.root.join("db/seeds/news_publications.rb")
load news_pubs_seed if File.exist?(news_pubs_seed)

puts "\n=== Seeding Complete ==="
puts "Channels: #{Channel.count}"
puts "Jurisdictions: #{Jurisdiction.count}"
puts "Offices: #{Office.count}"
puts "Elections: #{Election.count}"
puts "Races: #{Race.count}"
puts "People: #{Person.count}"
puts "Candidacies: #{Candidacy.count}"
puts "Ballot Measures: #{BallotMeasure.count}"
puts "Publications: #{Publication.count}"
puts "Organizations: #{Organization.count}"
puts "X Accounts: #{XAccount.count}"

# Note: Run these commands manually after seeding:
# rails districts:import_all       # Import district boundaries
# rails publications:sync_all      # Crawl all publications (uses Firecrawl API credits)
# rails x:sync_all                 # Sync all X accounts (uses X API)
