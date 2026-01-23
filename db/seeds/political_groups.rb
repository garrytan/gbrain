# Political Groups Seed Data
# Run with: rails runner db/seeds/political_groups.rb

groups = [
  {
    name: "GrowSF",
    slug: "growsf",
    description: "A pro-housing, pro-transit, pro-small-business advocacy group working to make San Francisco more livable and affordable.",
    mission_statement: "Make San Francisco the best city it can be by fighting for more housing, safer streets, and a thriving economy.",
    core_issues: %w[housing public_safety small_business transit],
    policy_positions: {
      "housing" => "Build more housing at all income levels, streamline approvals",
      "public_safety" => "Effective policing with accountability, address open drug markets",
      "small_business" => "Reduce regulations and fees, support local businesses",
      "transit" => "Faster, more reliable Muni and BART"
    },
    website_url: "https://growsf.org",
    membership_url: "https://growsf.org/join",
    region: "sf",
    group_type: "advocacy"
  },
  {
    name: "California YIMBY",
    slug: "ca-yimby",
    description: "California's largest pro-housing organization, fighting to end the housing shortage through advocacy and legislation.",
    mission_statement: "Make housing abundant, affordable, and climate-friendly across California.",
    core_issues: %w[housing zoning transit climate],
    policy_positions: {
      "housing" => "Legalize housing, especially near transit; end exclusionary zoning",
      "zoning" => "Reform single-family zoning, allow ADUs and multi-family everywhere",
      "transit" => "Build housing near transit to reduce car dependency",
      "climate" => "Dense housing near jobs reduces emissions"
    },
    website_url: "https://cayimby.org",
    membership_url: "https://cayimby.org/join",
    region: "california",
    group_type: "advocacy"
  },
  {
    name: "Abundant SF",
    slug: "abundant-sf",
    description: "A San Francisco-focused YIMBY group working to make housing abundant through local advocacy and neighborhood organizing.",
    mission_statement: "Create housing abundance in San Francisco so everyone can afford to live here.",
    core_issues: %w[housing zoning affordability],
    policy_positions: {
      "housing" => "Build at all income levels, especially in wealthy neighborhoods",
      "zoning" => "Upzone the whole city, end parking minimums",
      "affordability" => "More supply = lower prices, support social housing"
    },
    website_url: "https://www.abundantsf.org",
    membership_url: "https://www.abundantsf.org",
    region: "sf",
    group_type: "advocacy"
  },
  {
    name: "SF Democratic County Central Committee",
    slug: "sf-dccc",
    description: "The official governing body of the San Francisco Democratic Party. Endorses candidates and ballot measures.",
    mission_statement: "Advance Democratic values in San Francisco through endorsements, voter outreach, and party building.",
    core_issues: %w[democratic_party elections endorsements],
    policy_positions: {
      "democratic_party" => "Support Democratic candidates and values",
      "elections" => "Endorse candidates for local office"
    },
    website_url: "https://www.sfdemocrats.org",
    membership_url: nil,
    region: "sf",
    group_type: "party_club"
  },
  {
    name: "Stop Crime SF",
    slug: "stop-crime-sf",
    description: "A public safety advocacy group focused on reducing crime and making San Francisco safer through evidence-based policies.",
    mission_statement: "Make San Francisco safe for all residents through effective prosecution, policing, and crime prevention.",
    core_issues: %w[public_safety crime prosecution],
    policy_positions: {
      "public_safety" => "Support effective policing and prosecution",
      "crime" => "Hold criminals accountable, especially for repeat offenses",
      "prosecution" => "Support DAs who actually prosecute crimes"
    },
    website_url: "https://stopcrimesf.com",
    membership_url: "https://stopcrimesf.com",
    region: "sf",
    group_type: "advocacy"
  },
  {
    name: "ConnectedSF",
    slug: "connectedsf",
    description: "A center-right civic engagement organization focused on public safety, drug enforcement near schools and parks, and supporting small businesses against overregulation.",
    mission_statement: "Foster civic engagement for a healthy San Francisco community through balanced policies that prioritize safety and local business.",
    core_issues: %w[public_safety drug_enforcement small_business neighborhoods],
    policy_positions: {
      "public_safety" => "Comprehensive SFPD enforcement targeting drug use and trafficking near parks, playgrounds, and schools",
      "drug_enforcement" => "Take back our streets from open drug markets",
      "small_business" => "Fair solutions that support local businesses without destabilizing neighborhoods",
      "parking" => "Oppose converting free residential parking to paid parking"
    },
    website_url: "https://www.connectedsf.com",
    membership_url: "https://www.connectedsf.com",
    region: "sf",
    group_type: "advocacy"
  },
  {
    name: "San Francisco Briones Society",
    slug: "briones-society",
    description: "A club for center-right Republicans, principled conservatives, and independents advocating for pragmatic solutions to San Francisco's challenges. Named after Juana Briones, the founding mother of San Francisco.",
    mission_statement: "Principled conservatives who believe all San Franciscans deserve safe neighborhoods, school choice, and clean government.",
    core_issues: %w[public_safety school_choice government_accountability republican],
    policy_positions: {
      "public_safety" => "Safe neighborhoods for all San Franciscans",
      "school_choice" => "Support educational choice and options for families",
      "government_accountability" => "Clean, accountable local government",
      "republican" => "Moderate, pragmatic Republican representation in SF politics"
    },
    website_url: "https://www.brionessociety.org",
    membership_url: "https://www.brionessociety.org",
    region: "sf",
    group_type: "party_club"
  },
  {
    name: "Neighbors for a Better San Francisco",
    slug: "neighbors-sf",
    description: "A well-funded moderate PAC focused on public safety, homelessness solutions, public education, and fiscal responsibility. Led successful recalls of school board members and DA Chesa Boudin.",
    mission_statement: "Dedicated San Franciscans committed to public safety, serious solutions to homelessness, high-quality public education, fiscal responsibility, and good government.",
    core_issues: %w[public_safety homelessness education fiscal_responsibility],
    policy_positions: {
      "public_safety" => "Restore public safety, support effective prosecution",
      "homelessness" => "Serious, results-oriented solutions to homelessness",
      "education" => "High-quality public schools, accountability for school board",
      "fiscal_responsibility" => "Responsible city budgeting and spending"
    },
    website_url: "https://www.neighborsbettersf.com",
    membership_url: "https://www.neighborsbettersf.com",
    region: "sf",
    group_type: "pac"
  }
]

puts "Creating/updating political groups..."

groups.each do |group_data|
  group = PoliticalGroup.find_or_initialize_by(slug: group_data[:slug])
  group.assign_attributes(group_data)

  if group.save
    puts "  ✓ #{group.name}"
  else
    puts "  ✗ #{group.name}: #{group.errors.full_messages.join(', ')}"
  end
end

puts "\nDone! #{PoliticalGroup.count} political groups in database."
