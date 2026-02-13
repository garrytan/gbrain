# Channel Ontology Seed Data
# Run with: bin/rails channels:seed

puts "Seeding channels..."

# Issue Channels (21 total)
ISSUE_CHANNELS = [
  {
    name: "business_taxes",
    display_name: "Business Taxes & Prop M",
    description: "Business taxation policy, gross receipts tax, CEO tax, downtown recovery initiatives",
    keywords: ["prop m", "ceo tax", "gross receipts", "downtown recovery", "business tax", "payroll tax"],
    position: 1
  },
  {
    name: "housing",
    display_name: "Housing & YIMBY",
    description: "Housing policy, zoning reform, YIMBY movement, building permits, affordable housing",
    keywords: ["housing", "yimby", "nimby", "zoning", "permits", "affordable housing", "build more", "housing crisis", "rent control"],
    position: 2
  },
  {
    name: "public_safety",
    display_name: "Public Safety & Policing",
    description: "Crime, law enforcement, SFPD, surveillance technology, theft, violent crime",
    keywords: ["crime", "police", "sfpd", "flock", "theft", "robbery", "assault", "public safety", "cops", "law enforcement"],
    position: 3
  },
  {
    name: "homelessness",
    display_name: "Homelessness & Drug Crisis",
    description: "Homelessness policy, fentanyl crisis, drug treatment, recovery programs",
    keywords: ["homeless", "fentanyl", "treatment", "recovery", "rehab", "encampment", "shelter", "drug crisis", "overdose", "addiction"],
    position: 4
  },
  {
    name: "merit_excellence",
    display_name: "Merit & Excellence",
    description: "American dream, meritocracy, educational excellence, standardized testing, gifted programs",
    keywords: ["american dream", "merit", "algebra", "sat", "gifted", "excellence", "meritocracy", "standardized test", "talented"],
    position: 5
  },
  {
    name: "sf_politicians",
    display_name: "SF Politicians",
    description: "San Francisco Board of Supervisors, Mayor, local elected officials",
    keywords: ["supervisor", "board of supervisors", "sf mayor", "city hall"],
    position: 6
  },
  {
    name: "state_politicians",
    display_name: "State Politicians",
    description: "California Governor, State Assembly, State Senate, state elected officials",
    keywords: ["governor", "newsom", "state assembly", "state senate", "sacramento", "ca legislature"],
    position: 7
  },
  {
    name: "federal_politicians",
    display_name: "Federal Politicians",
    description: "US Congress, Senate, federal elected officials",
    keywords: ["congress", "ro khanna", "pelosi", "senator", "representative", "federal"],
    position: 8
  },
  {
    name: "immigration",
    display_name: "Skilled Immigration",
    description: "H1B visas, skilled worker immigration, tech talent, immigration reform",
    keywords: ["h1b", "visa", "skilled workers", "immigration", "green card", "immigrant founder"],
    position: 9
  },
  {
    name: "tech_antitrust",
    display_name: "Tech Antitrust & M&A",
    description: "Antitrust enforcement, tech mergers and acquisitions, FTC policy",
    keywords: ["antitrust", "merger", "ftc", "monopoly", "acquisition", "lina khan"],
    position: 10
  },
  {
    name: "state_capacity",
    display_name: "State Capacity & Accountability",
    description: "Government efficiency, bureaucracy, waste, fraud, corruption, accountability",
    keywords: ["bureaucracy", "waste", "fraud", "abuse", "corruption", "accountability", "state capacity", "government efficiency", "doge"],
    position: 11
  },
  {
    name: "elections",
    display_name: "Elections & Voting Integrity",
    description: "Election integrity, ballot measures, voting systems, campaign finance",
    keywords: ["election", "ballot harvesting", "voter id", "voting", "campaign", "ranked choice"],
    position: 12
  },
  {
    name: "sf_propositions",
    display_name: "SF Ballot Measures",
    description: "San Francisco ballot propositions and measures",
    keywords: ["sf prop", "sf ballot", "san francisco proposition", "sf measure"],
    position: 13
  },
  {
    name: "ca_propositions",
    display_name: "CA Ballot Measures",
    description: "California statewide ballot propositions",
    keywords: ["ca prop", "california ballot", "california proposition", "state prop"],
    position: 14
  },
  {
    name: "tech_regulation",
    display_name: "Tech & Startup Regulation",
    description: "AI regulation, tech policy, startup regulations, SB 1047",
    keywords: ["sb1047", "ai regulation", "lab ban", "tech regulation", "startup regulation", "ai safety"],
    position: 15
  },
  {
    name: "transit",
    display_name: "Transit & Safety",
    description: "Public transit, BART, Muni, transit crime, transportation policy",
    keywords: ["bart", "muni", "transit crime", "transit", "caltrain", "transportation"],
    position: 16
  },
  {
    name: "wealth_taxes",
    display_name: "Wealth & Billionaire Taxes",
    description: "Wealth taxes, billionaire taxes, exit taxes, capital gains",
    keywords: ["billionaire tax", "wealth tax", "exit tax", "unrealized gains", "capital gains"],
    position: 17
  },
  {
    name: "fiscal",
    display_name: "Budgets & Fiscal Policy",
    description: "Government budgets, deficits, pensions, fiscal responsibility",
    keywords: ["budget", "deficit", "pension", "fiscal", "spending", "debt"],
    position: 18
  },
  {
    name: "criminal_justice",
    display_name: "Criminal Justice",
    description: "District Attorney, prosecution policy, criminal justice reform, diversion programs",
    keywords: ["da", "boudin", "jenkins", "diversion", "prosecution", "criminal justice", "district attorney"],
    position: 19
  },
  {
    name: "small_business",
    display_name: "Small Business & Regulation",
    description: "Small business policy, storefront regulations, permitting, local commerce",
    keywords: ["small business", "storefront", "permits", "local business", "mom and pop", "permitting"],
    position: 20
  },
  {
    name: "media_narrative",
    display_name: "Media & Narrative",
    description: "Media coverage, narrative framing, local journalism, media bias",
    keywords: ["narrative", "media", "sfist", "chronicle", "journalism", "coverage", "reporter"],
    position: 21
  },
  {
    name: "economic_policy",
    display_name: "Economic Policy & Capitalism",
    description: "Economic policy, capitalism, free markets, regulation, trade policy",
    keywords: ["capitalism", "free market", "economics", "trade", "tariff", "regulation", "gdp", "recession", "inflation"],
    position: 22
  },
  {
    name: "international",
    display_name: "International Politics",
    description: "International affairs, foreign policy, geopolitics, global issues",
    keywords: ["china", "russia", "europe", "foreign policy", "geopolitics", "international", "nato", "trade war", "sanctions"],
    position: 23
  },
  {
    name: "american_ideals",
    display_name: "American Ideals & Founding",
    description: "American founding principles, constitution, liberty, patriotism",
    keywords: ["constitution", "founding fathers", "liberty", "freedom", "patriot", "american dream", "declaration", "bill of rights"],
    position: 24
  },
  {
    name: "asian_american",
    display_name: "Asian American Issues",
    description: "Asian American representation, anti-Asian hate crimes, AAPI advocacy, model minority myth, affirmative action impact",
    keywords: ["asian american", "aapi", "anti-asian", "chinatown", "asian hate", "stop asian hate", "model minority", "asian representation"],
    position: 25
  },
  {
    name: "pro_technology",
    display_name: "Pro-Technology & Innovation",
    description: "Technology optimism, innovation policy, building the future, startups, abundance agenda",
    keywords: ["technology", "innovation", "startup", "abundance", "progress", "techno-optimism", "build", "silicon valley", "venture capital", "ai", "nuclear", "energy"],
    position: 25
  },
  {
    name: "ideas",
    display_name: "Ideas & Political Philosophy",
    description: "Political philosophy, history, justice, biographies, and ideas that don't fit other categories",
    keywords: ["philosophy", "history", "justice", "liberty", "biography", "political theory"],
    position: 100
  }
].freeze

# Key Propositions
PROPOSITION_CHANNELS = [
  {
    name: "sf_prop_m_2024",
    display_name: "SF Prop M (2024)",
    description: "San Francisco Proposition M - Business Tax Reform (November 2024)",
    keywords: ["prop m", "proposition m"],
    metadata: { election_date: "2024-11-05", jurisdiction: "sf", number: "M" },
    position: 1
  },
  {
    name: "ca_prop_36_2024",
    display_name: "CA Prop 36 (2024)",
    description: "California Proposition 36 - Criminal Sentencing Reform (November 2024)",
    keywords: ["prop 36", "proposition 36"],
    metadata: { election_date: "2024-11-05", jurisdiction: "ca", number: "36" },
    position: 2
  },
  {
    name: "ca_prop_47_2014",
    display_name: "CA Prop 47 (2014)",
    description: "California Proposition 47 - Reduced Criminal Penalties (November 2014)",
    keywords: ["prop 47", "proposition 47"],
    metadata: { election_date: "2014-11-04", jurisdiction: "ca", number: "47" },
    position: 3
  }
].freeze

# Key Races
RACE_CHANNELS = [
  {
    name: "sf_mayor_2024",
    display_name: "SF Mayor 2024",
    description: "San Francisco Mayoral Election - November 2024",
    keywords: ["sf mayor", "lurie", "breed", "farrell", "peskin"],
    metadata: { election_date: "2024-11-05", office: "mayor", jurisdiction: "sf" },
    position: 1
  },
  {
    name: "sf_da_2024",
    display_name: "SF District Attorney 2024",
    description: "San Francisco District Attorney Election - November 2024",
    keywords: ["sf da", "district attorney election"],
    metadata: { election_date: "2024-11-05", office: "da", jurisdiction: "sf" },
    position: 2
  }
].freeze

# Region Channels (13 total)
REGION_CHANNELS = [
  {
    name: "sf_bay_area",
    display_name: "SF Bay Area",
    description: "San Francisco Bay Area catch-all — regional issues spanning multiple cities",
    keywords: ["bay area", "sf bay area", "san francisco bay area", "bay region"],
    position: 1
  },
  {
    name: "sf",
    display_name: "San Francisco",
    description: "San Francisco city — local politics, neighborhoods, city government",
    keywords: ["san francisco", "sf", "the city", "mission", "soma", "tenderloin", "sunset", "richmond", "marina", "castro", "haight", "noe valley", "potrero hill", "dogpatch", "bayview", "excelsior", "outer sunset"],
    position: 2
  },
  {
    name: "berkeley",
    display_name: "Berkeley",
    description: "Berkeley — UC Berkeley, local politics, city government",
    keywords: ["berkeley", "cal", "uc berkeley", "telegraph ave"],
    position: 3
  },
  {
    name: "oakland",
    display_name: "Oakland",
    description: "Oakland — local politics, neighborhoods, city government",
    keywords: ["oakland", "east oakland", "west oakland", "lake merritt", "jack london square", "temescal", "rockridge", "piedmont"],
    position: 4
  },
  {
    name: "south_bay",
    display_name: "South Bay",
    description: "South Bay — San Jose, Sunnyvale, Cupertino, Mountain View, Palo Alto, Santa Clara, Milpitas",
    keywords: ["south bay", "san jose", "sunnyvale", "cupertino", "mountain view", "palo alto", "santa clara", "milpitas", "campbell", "los gatos", "saratoga"],
    position: 5
  },
  {
    name: "peninsula",
    display_name: "Peninsula",
    description: "Peninsula — San Mateo, Redwood City, Burlingame, Daly City, South San Francisco, Menlo Park",
    keywords: ["peninsula", "san mateo", "redwood city", "burlingame", "daly city", "south san francisco", "menlo park", "foster city", "san carlos", "belmont", "half moon bay"],
    position: 6
  },
  {
    name: "east_bay",
    display_name: "East Bay",
    description: "East Bay — Walnut Creek, Concord, Fremont, Hayward, Richmond, Livermore, Dublin, Pleasanton",
    keywords: ["east bay", "walnut creek", "concord", "fremont", "hayward", "richmond", "livermore", "dublin", "pleasanton", "antioch", "san ramon", "danville", "contra costa"],
    position: 7
  },
  {
    name: "los_angeles",
    display_name: "Los Angeles",
    description: "Los Angeles metro area — LA city and county politics, neighborhoods",
    keywords: ["los angeles", "la", "hollywood", "dtla", "venice", "santa monica", "pasadena", "long beach", "glendale", "burbank"],
    position: 8
  },
  {
    name: "san_diego",
    display_name: "San Diego",
    description: "San Diego metro area — city and county politics",
    keywords: ["san diego", "sd", "la jolla", "chula vista", "oceanside", "carlsbad", "escondido"],
    position: 9
  },
  {
    name: "sacramento",
    display_name: "Sacramento",
    description: "Sacramento metro area — state capital, local and state politics",
    keywords: ["sacramento", "sac", "sacto", "elk grove", "roseville", "folsom", "west sacramento"],
    position: 10
  },
  {
    name: "nyc",
    display_name: "New York City",
    description: "New York City — Manhattan, Brooklyn, Queens, Bronx, Staten Island",
    keywords: ["new york", "nyc", "manhattan", "brooklyn", "queens", "bronx", "staten island", "new york city"],
    position: 11
  },
  {
    name: "seattle",
    display_name: "Seattle",
    description: "Seattle metro area — city politics, tech industry, Pacific Northwest",
    keywords: ["seattle", "bellevue", "redmond", "tacoma", "king county", "puget sound"],
    position: 12
  },
  {
    name: "portland",
    display_name: "Portland",
    description: "Portland metro area — city politics, Oregon governance",
    keywords: ["portland", "pdx", "multnomah county", "beaverton", "hillsboro"],
    position: 13
  }
].freeze

def seed_channels(channels, channel_type)
  channels.each do |attrs|
    channel = Channel.find_or_initialize_by(name: attrs[:name])
    channel.assign_attributes(
      channel_type: channel_type,
      display_name: attrs[:display_name],
      description: attrs[:description],
      keywords: attrs[:keywords] || [],
      metadata: attrs[:metadata] || {},
      position: attrs[:position] || 0,
      is_active: true
    )
    if channel.new_record?
      channel.save!
      puts "  Created #{channel_type}: #{attrs[:display_name]}"
    elsif channel.changed?
      channel.save!
      puts "  Updated #{channel_type}: #{attrs[:display_name]}"
    else
      puts "  Unchanged #{channel_type}: #{attrs[:display_name]}"
    end
  end
end

seed_channels(ISSUE_CHANNELS, "issue")
seed_channels(PROPOSITION_CHANNELS, "proposition")
seed_channels(RACE_CHANNELS, "race")
seed_channels(REGION_CHANNELS, "region")

# System channel: "ignored" for non-political content
Channel.find_or_create_ignored!
puts "  Created system: Ignored" unless Channel.ignored.persisted?

puts "\nChannel seeding complete!"
puts "  Issues: #{Channel.issues.count}"
puts "  Propositions: #{Channel.propositions.count}"
puts "  Races: #{Channel.races.count}"
puts "  Regions: #{Channel.regions.count}"
puts "  System: #{Channel.where(channel_type: 'system').count}"
puts "  Total: #{Channel.count}"
