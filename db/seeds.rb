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

# Create a sample blog post
if Post.count == 0
  post = Post.create!(
    title: "Welcome to Garry's List",
    slug: "welcome-to-garryslist",
    author: admin,
    visibility: "public",
    status: "published",
    published_at: Time.current
  )
  post.content = "<p>Welcome to Garry's List, a 501(c)(4) civic engagement organization dedicated to building a more informed and active citizenry.</p><p>We believe in the power of community engagement and informed participation in our democracy. Through our platform, verified members can access exclusive content, participate in discussions, and stay informed about issues that matter.</p><h2>Getting Started</h2><p>To become a verified member, you'll need to demonstrate $1,000 or more in donations to 501(c)(4) organizations. This ensures our community is made up of people who are actively invested in civic causes.</p>"
  post.save!
  puts "Sample post created"
end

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
