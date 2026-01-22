# Create admin user
admin = User.find_or_create_by!(email_address: "admin@garryslist.org") do |user|
  user.name = "Admin"
  user.password = "password123"
  user.admin = true
  user.verification_status = "verified"
end
puts "Admin user created: admin@garryslist.org / password123"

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

# Create election data for chat
if Election.count == 0
  election = Election.create!(
    name: "November 2026 General Election",
    date: Date.new(2026, 11, 4),
    jurisdiction: "San Francisco",
    registration_deadline: Date.new(2026, 10, 20),
    early_voting_start: Date.new(2026, 10, 7)
  )
  puts "Election created: #{election.name}"

  # Create races
  mayor_race = Race.create!(
    election: election,
    name: "Mayor",
    jurisdiction: "San Francisco",
    district_type: "citywide"
  )

  d6_race = Race.create!(
    election: election,
    name: "Supervisor",
    jurisdiction: "San Francisco",
    district_type: "supervisor",
    district_number: 6
  )

  d10_race = Race.create!(
    election: election,
    name: "Supervisor",
    jurisdiction: "San Francisco",
    district_type: "supervisor",
    district_number: 10
  )

  puts "Races created"

  # Create candidates
  # Mayor race
  daniel_lurie = Candidate.create!(
    race: mayor_race,
    name: "Daniel Lurie",
    party: "Democrat",
    gl_endorsement: :endorsed,
    endorsement_reasoning: "Daniel Lurie brings a fresh perspective and genuine commitment to solving SF's problems. He's not a career politician, which means he's not captured by the special interests that have kept this city stuck. His track record with Tipping Point shows he knows how to actually get things done on homelessness and poverty - not just talk about it. The thing people miss is that sometimes you need someone from outside the system to fix a broken system.",
    positions: { "housing" => "pro-building", "public_safety" => "strong", "homelessness" => "pragmatic" },
    bio_summary: "Founder of Tipping Point Community, a nonprofit focused on fighting poverty in the Bay Area.",
    campaign_url: "https://daniellurie.com"
  )

  mark_farrell = Candidate.create!(
    race: mayor_race,
    name: "Mark Farrell",
    party: "Democrat",
    gl_endorsement: :no_position,
    endorsement_reasoning: nil,
    positions: { "housing" => "moderate", "public_safety" => "strong", "homelessness" => "moderate" },
    bio_summary: "Former SF Supervisor and interim Mayor. Venture capitalist.",
    campaign_url: "https://markfarrell.com"
  )

  london_breed = Candidate.create!(
    race: mayor_race,
    name: "London Breed",
    party: "Democrat",
    gl_endorsement: :not_endorsed,
    endorsement_reasoning: "Look, London Breed has had her shot. Eight years is a long time, and let's look at what actually happened - housing production is still way below what we need, the downtown is emptier than ever, and the city's response to the fentanyl crisis has been inconsistent at best. There are some things she got right, but the question voters need to ask is: do we want four more years of the same approach?",
    positions: { "housing" => "moderate", "public_safety" => "moderate", "homelessness" => "status-quo" },
    bio_summary: "Current Mayor of San Francisco since 2018.",
    campaign_url: "https://londonbreed.com"
  )

  # D6 Supervisor race
  matt_dorsey = Candidate.create!(
    race: d6_race,
    name: "Matt Dorsey",
    party: "Democrat",
    gl_endorsement: :endorsed,
    endorsement_reasoning: "Matt Dorsey gets it on public safety. He's been one of the few supervisors willing to call out the enabling culture that let the Tenderloin and SoMa spiral. His personal experience with addiction gives him a perspective that's both compassionate AND realistic about what actually helps people recover. That combination is rare in SF politics.",
    positions: { "housing" => "pro-building", "public_safety" => "strong", "homelessness" => "pragmatic" },
    bio_summary: "Current D6 Supervisor, former SF Police Department communications director.",
    campaign_url: "https://mattdorsey.com"
  )

  # D10 Supervisor race
  shamann_walton = Candidate.create!(
    race: d10_race,
    name: "Shamann Walton",
    party: "Democrat",
    gl_endorsement: :not_endorsed,
    endorsement_reasoning: "Shamann Walton has consistently opposed housing production and supported policies that have made San Francisco less safe and more expensive. Here's what the data shows: under his leadership, D10 has seen some of the lowest housing production rates in the city while costs have continued to climb.",
    positions: { "housing" => "restrictive", "public_safety" => "reform-focused", "homelessness" => "services-first" },
    bio_summary: "Current D10 Supervisor and Board President.",
    campaign_url: "https://shamannwalton.com"
  )

  puts "Candidates created"

  # Create ballot measures
  BallotMeasure.create!(
    election: election,
    identifier: "Prop A",
    title: "School Bond",
    official_summary: "Authorizes the San Francisco Unified School District to issue $790 million in bonds for school facility improvements.",
    gl_position: :yes,
    gl_reasoning: "Our schools need investment. The buildings are aging, and good facilities matter for student outcomes. This is what bonds are for - long-term infrastructure that benefits multiple generations. Vote YES.",
    plain_english_summary: "A $790 million bond to fix and upgrade San Francisco public schools."
  )

  BallotMeasure.create!(
    election: election,
    identifier: "Prop B",
    title: "Community Health and Safety Bond",
    official_summary: "Authorizes $390 million in bonds for health and safety infrastructure.",
    gl_position: :yes,
    gl_reasoning: "This funds critical infrastructure including a new psychiatric facility and emergency services. Mental health treatment capacity is desperately needed. YES.",
    plain_english_summary: "A bond for health facilities, emergency services, and a new mental health treatment center."
  )

  BallotMeasure.create!(
    election: election,
    identifier: "Prop C",
    title: "Inspector General for Homelessness",
    official_summary: "Creates an independent Inspector General to oversee homelessness spending.",
    gl_position: :yes,
    gl_reasoning: "Here's what I find interesting: we spend over $1 billion on homelessness annually with limited accountability. An independent watchdog is basic good governance. The people opposing this don't want transparency, which tells you everything you need to know. YES.",
    plain_english_summary: "Creates an independent office to audit how the city spends money on homelessness programs."
  )

  BallotMeasure.create!(
    election: election,
    identifier: "Prop D",
    title: "Streamlined Approvals",
    official_summary: "Reduces bureaucratic requirements for certain city projects.",
    gl_position: :yes,
    gl_reasoning: "SF's approval processes are broken. Projects that should take months take years. This measure cuts through some of the red tape. Is it perfect? No. But it's a step in the right direction. YES.",
    plain_english_summary: "Speeds up approval processes for housing, business, and infrastructure projects."
  )

  BallotMeasure.create!(
    election: election,
    identifier: "Prop E",
    title: "Business Tax Reduction",
    official_summary: "Reduces certain business taxes to encourage economic activity.",
    gl_position: :yes,
    gl_reasoning: "Our downtown is dying, and we're still one of the highest-taxed cities in the country. At some point you have to ask: is this working? The data says no. This measure helps make SF competitive again. YES.",
    plain_english_summary: "Lowers some business taxes to attract and keep companies in San Francisco."
  )

  puts "Ballot measures created"
end
