# Organizations Seed Data
# Run with: rails runner db/seeds/organizations.rb
#
# GL Affinity Score Guide:
#   75-100: Strong ally - recommend enthusiastically
#   50-74:  Aligned - recommend normally
#   25-49:  Weak ally - recommend with less enthusiasm
#   0-24:   Neutral - recommend with context
#   -1 to -49: Opposed - never recommend, don't name unless asked
#   -50 to -100: Strong opposition - never recommend, never name

organizations = [
  # ============================================
  # STRONG ALLIES (75-100)
  # ============================================

  {
    name: "Blueprint for a Better San Francisco",
    slug: "blueprint-sf",
    description: "The merger of TogetherSF and Neighbors for a Better SF, creating the largest civic engagement organization in San Francisco with over 93,000 members. Focused on public safety, housing, and government accountability.",
    mission_statement: "Unite San Franciscans to build a safer, more livable city through evidence-based policy and civic engagement.",
    core_issues: %w[public_safety housing homelessness education fiscal_responsibility],
    policy_positions: {
      "public_safety" => "Restore effective policing and prosecution",
      "housing" => "Build more housing at all income levels",
      "homelessness" => "Results-oriented solutions with accountability",
      "education" => "High-quality public schools with accountability"
    },
    website_url: "https://www.blueprintforsf.org",
    membership_url: "https://www.blueprintforsf.org/join",
    region: "sf",
    group_type: "advocacy",
    gl_affinity_score: 100
  },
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
    logo_url: "https://www.google.com/s2/favicons?domain=growsf.org&sz=128",
    accent_color: "#1f6feb",
    membership_url: "https://growsf.org/join",
    region: "sf",
    group_type: "advocacy",
    gl_affinity_score: 100,
    url_patterns: [
      { "type" => "domain", "pattern" => "growsf.org" }
    ]
  },
  {
    name: "Friends of Lowell Foundation",
    slug: "friends-of-lowell",
    description: "Advocates for merit-based admissions at Lowell High School and academic excellence in San Francisco public schools.",
    mission_statement: "Preserve and strengthen merit-based admissions at Lowell High School.",
    core_issues: %w[education],
    policy_positions: {
      "education" => "Support merit-based admissions and academic excellence"
    },
    website_url: "https://friendsoflowell.org",
    membership_url: "https://friendsoflowell.org",
    region: "sf",
    group_type: "advocacy",
    gl_affinity_score: 99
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
    logo_url: "https://www.google.com/s2/favicons?domain=stopcrimesf.com&sz=128",
    accent_color: "#b91c1c",
    membership_url: "https://stopcrimesf.com",
    region: "sf",
    group_type: "advocacy",
    gl_affinity_score: 100
  },
  {
    name: "Ed Lee Democratic Club",
    slug: "ed-lee-democratic-club",
    description: "A moderate Asian American political club named after the late Mayor Ed Lee, focusing on pragmatic solutions and community engagement.",
    mission_statement: "Honor Mayor Ed Lee's legacy of inclusive, pragmatic leadership through civic engagement and candidate support.",
    core_issues: %w[democratic_party housing public_safety small_business],
    policy_positions: {
      "democratic_party" => "Moderate, pragmatic Democratic values",
      "housing" => "Support housing development and affordability",
      "public_safety" => "Safe communities for all"
    },
    website_url: "https://www.edleedems.org/june2026/",
    logo_url: "https://www.google.com/s2/favicons?domain=edleedems.org&sz=128",
    accent_color: "#dc2626",
    membership_url: "https://edleedemclub.org/join",
    region: "sf",
    group_type: "party_club",
    gl_affinity_score: 100
  },
  {
    name: "DEAR Community",
    slug: "dear-community",
    description: "Asian American advocacy organization focused on civic engagement and community empowerment.",
    mission_statement: "Empower Asian American communities through civic participation and advocacy.",
    core_issues: %w[public_safety education small_business],
    policy_positions: {
      "public_safety" => "Safe neighborhoods for all communities"
    },
    website_url: "https://dearcommunity.org",
    membership_url: "https://dearcommunity.org",
    region: "sf",
    group_type: "advocacy",
    gl_affinity_score: 100
  },
  {
    name: "Asian American Voices in SF",
    slug: "asian-american-voices-sf",
    description: "Civic engagement organization amplifying Asian American voices in San Francisco politics and policy.",
    mission_statement: "Ensure Asian American voices are heard in San Francisco's civic discourse.",
    core_issues: %w[public_safety education small_business],
    policy_positions: {
      "public_safety" => "Support safe communities"
    },
    region: "sf",
    group_type: "advocacy",
    gl_affinity_score: 100
  },
  {
    name: "CADC (Chinese American Democratic Club)",
    slug: "cadc",
    description: "One of the oldest and most influential moderate Asian American political clubs in San Francisco.",
    mission_statement: "Promote civic participation and political engagement in the Chinese American community.",
    core_issues: %w[democratic_party public_safety education small_business],
    policy_positions: {
      "democratic_party" => "Moderate Democratic values",
      "public_safety" => "Support effective public safety policies"
    },
    website_url: "https://www.cadcsf.org",
    membership_url: "https://www.cadcsf.org/membership",
    region: "sf",
    group_type: "party_club",
    gl_affinity_score: 99
  },
  {
    name: "Housing Action Coalition",
    slug: "housing-action-coalition",
    description: "Statewide housing policy organization advocating for housing production and affordability across California.",
    mission_statement: "Advocate for abundant housing for all Californians through policy reform and project support.",
    core_issues: %w[housing zoning affordability],
    policy_positions: {
      "housing" => "Support housing production at all income levels",
      "zoning" => "Reform exclusionary zoning laws"
    },
    website_url: "https://housingactioncoalition.org",
    membership_url: "https://housingactioncoalition.org/join",
    region: "california",
    group_type: "advocacy",
    gl_affinity_score: 90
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
    logo_url: "https://www.google.com/s2/favicons?domain=cayimby.org&sz=128",
    accent_color: "#16a34a",
    membership_url: "https://cayimby.org/join",
    region: "california",
    group_type: "advocacy",
    gl_affinity_score: 90,
    url_patterns: [
      { "type" => "domain", "pattern" => "cayimby.org" }
    ]
  },
  {
    name: "Families for San Francisco",
    slug: "families-sf",
    description: "Parent-led organization advocating for safe streets, quality public schools, and government accountability.",
    mission_statement: "Make San Francisco a great place to raise a family.",
    core_issues: %w[education public_safety government_accountability],
    policy_positions: {
      "education" => "Quality public schools with accountability",
      "public_safety" => "Safe streets and neighborhoods for families"
    },
    website_url: "https://familiesforsf.org",
    membership_url: "https://familiesforsf.org",
    region: "sf",
    group_type: "advocacy",
    gl_affinity_score: 85
  },
  {
    name: "SF Parent Action",
    slug: "sf-parent-action",
    description: "Parent advocacy organization focused on improving San Francisco public schools.",
    mission_statement: "Fight for excellent public schools for all San Francisco children.",
    core_issues: %w[education],
    policy_positions: {
      "education" => "Support quality public education and school accountability"
    },
    website_url: "https://sfparentaction.org",
    logo_url: "https://www.google.com/s2/favicons?domain=sfparentaction.org&sz=128",
    accent_color: "#ea580c",
    membership_url: "https://sfparentaction.org",
    region: "sf",
    group_type: "advocacy",
    gl_affinity_score: 85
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
    logo_url: "https://www.google.com/s2/favicons?domain=abundantsf.org&sz=128",
    accent_color: "#2563eb",
    membership_url: "https://www.abundantsf.org",
    region: "sf",
    group_type: "advocacy",
    gl_affinity_score: 80
  },

  # ============================================
  # WEAK ALLIES (25-49)
  # ============================================

  {
    name: "YIMBY Action",
    slug: "yimby-action",
    description: "Pro-housing organization that has struggled with organizational issues despite good intentions.",
    mission_statement: "End the housing shortage.",
    core_issues: %w[housing zoning],
    policy_positions: {
      "housing" => "Build more housing"
    },
    website_url: "https://yimbyaction.org",
    logo_url: "https://www.google.com/s2/favicons?domain=yimbyaction.org&sz=128",
    accent_color: "#15803d",
    membership_url: "https://yimbyaction.org",
    region: "sf",
    group_type: "advocacy",
    gl_affinity_score: 49
  },

  # ============================================
  # EXISTING ALLIES (keeping from original seeds)
  # ============================================

  {
    name: "SF Democratic County Central Committee",
    slug: "sf-dccc",
    description: "The official governing body of the San Francisco Democratic Party. Endorses candidates and ballot measures.",
    mission_statement: "Advance Democratic values in San Francisco through endorsements, voter outreach, and party building.",
    core_issues: %w[democratic_party endorsements],
    policy_positions: {
      "democratic_party" => "Support Democratic candidates and values"
    },
    website_url: "https://www.sfdems.org",
    logo_url: "https://www.google.com/s2/favicons?domain=sfdems.org&sz=128",
    accent_color: "#0f4c81",
    membership_url: "https://secure.actblue.com/donate/san-francisco-democratic-party--federal-account-1",
    region: "sf",
    group_type: "party_club",
    gl_affinity_score: 60
  },
  {
    name: "United Democratic Club",
    slug: "united-democratic-club",
    description: "A moderate Democratic club in San Francisco focused on pragmatic solutions and civic engagement.",
    mission_statement: "Unite Democrats around pragmatic, common-sense solutions for San Francisco.",
    core_issues: %w[democratic_party housing public_safety],
    policy_positions: {
      "democratic_party" => "Moderate Democratic values with focus on results"
    },
    website_url: "https://www.uniteddems.org",
    membership_url: "https://www.uniteddems.org/donate",
    region: "sf",
    group_type: "party_club",
    gl_affinity_score: 90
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
      "small_business" => "Fair solutions that support local businesses without destabilizing neighborhoods"
    },
    website_url: "https://www.connectedsf.com",
    logo_url: "https://www.google.com/s2/favicons?domain=connectedsf.com&sz=128",
    accent_color: "#be185d",
    membership_url: "https://www.connectedsf.com",
    region: "sf",
    group_type: "advocacy",
    gl_affinity_score: 75
  },
  {
    name: "San Francisco Briones Society",
    slug: "briones-society",
    description: "A club for center-right Republicans, principled conservatives, and independents advocating for pragmatic solutions to San Francisco's challenges.",
    mission_statement: "Principled conservatives who believe all San Franciscans deserve safe neighborhoods, school choice, and clean government.",
    core_issues: %w[public_safety government_accountability republican],
    policy_positions: {
      "public_safety" => "Safe neighborhoods for all San Franciscans",
      "government_accountability" => "Clean, accountable local government"
    },
    website_url: "https://www.brionessociety.org",
    membership_url: "https://www.brionessociety.org",
    region: "sf",
    group_type: "party_club",
    gl_affinity_score: 70
  },

  # ============================================
  # STRONG OPPOSITION (-50 to -100)
  # These are tracked but NEVER recommended
  # ============================================

  {
    name: "SF DSA (Democratic Socialists of America)",
    slug: "sf-dsa",
    description: "Far-left political organization aligned with Dean Preston and Jackie Fielder. Opposes market-rate housing construction and supports rent control expansion without any plan for actual housing production.",
    mission_statement: nil,
    core_issues: %w[housing],
    policy_positions: {
      "housing" => "Oppose market-rate housing, demand 100% affordable requirements"
    },
    region: "sf",
    group_type: "party_club",
    gl_affinity_score: -100
  },
  {
    name: "Chinese Progressive Association",
    slug: "chinese-progressive-association",
    description: "Far-left Chinatown organization that opposes moderate reform and aligns with progressive anti-development activists.",
    mission_statement: nil,
    core_issues: %w[housing],
    region: "sf",
    group_type: "advocacy",
    gl_affinity_score: -100
  },
  {
    name: "TODCO",
    slug: "todco",
    description: "John Elberling's organization that owns 8 low-income buildings but actively opposes ALL new housing construction. Files lawsuits against housing projects and pushes 100% affordable mandates that effectively kill development.",
    mission_statement: nil,
    core_issues: %w[housing],
    policy_positions: {
      "housing" => "Oppose all market-rate housing, sue to block projects"
    },
    region: "sf",
    group_type: "nonprofit",
    gl_affinity_score: -95
  },
  {
    name: "Coalition on Homelessness",
    slug: "coalition-on-homelessness",
    description: "Advocacy organization that consistently opposes navigation centers, shelters, and any enforcement. Has blocked solutions while homelessness has grown.",
    mission_statement: nil,
    core_issues: %w[homelessness],
    policy_positions: {
      "homelessness" => "Oppose shelters, navigation centers, and enforcement"
    },
    region: "sf",
    group_type: "advocacy",
    gl_affinity_score: -90
  },
  {
    name: "Neighborhoods United SF",
    slug: "neighborhoods-united-sf",
    description: "NIMBY coalition led by Katherine Petrin that filed a lawsuit in January 2025 to block San Francisco's Family Zoning plan that would have allowed more housing in residential neighborhoods.",
    mission_statement: nil,
    core_issues: %w[housing zoning],
    policy_positions: {
      "housing" => "Block housing through lawsuits and process"
    },
    region: "sf",
    group_type: "coalition",
    gl_affinity_score: -90
  },
  {
    name: "CCHO (Council of Community Housing Organizations)",
    slug: "ccho",
    description: "Umbrella organization for TODCO, MEDA, and Mission Housing that pushes 100% affordable requirements designed to kill market-rate housing projects.",
    mission_statement: nil,
    core_issues: %w[housing],
    policy_positions: {
      "housing" => "Demand 100% affordable requirements that kill projects"
    },
    region: "sf",
    group_type: "coalition",
    gl_affinity_score: -85
  },
  {
    name: "Chinese for Affirmative Action (CAA)",
    slug: "chinese-for-affirmative-action",
    description: "Despite the name, opposed merit-based admissions at Lowell High School and was on the wrong side of the school board recall debate.",
    mission_statement: nil,
    core_issues: %w[education],
    policy_positions: {
      "education" => "Opposed merit-based admissions"
    },
    region: "sf",
    group_type: "advocacy",
    gl_affinity_score: -85
  },
  {
    name: "Telegraph Hill Dwellers (THD)",
    slug: "telegraph-hill-dwellers",
    description: "Aaron Peskin's neighborhood group that has used 'historic preservation' arguments to block City College expansion and other development projects for decades.",
    mission_statement: nil,
    core_issues: %w[housing zoning],
    policy_positions: {
      "housing" => "Block development using historic preservation pretexts"
    },
    region: "sf",
    group_type: "advocacy",
    gl_affinity_score: -85
  },
  {
    name: "AAPI Victory Alliance",
    slug: "aapi-victory-alliance",
    description: "National progressive group with DSA-aligned politics that doesn't represent moderate Asian American viewpoints.",
    mission_statement: nil,
    core_issues: %w[],
    region: "national",
    group_type: "advocacy",
    gl_affinity_score: -80
  },
  {
    name: "Coalition for San Francisco Neighborhoods (CSFN)",
    slug: "csfn",
    description: "Umbrella NIMBY organization that coordinates neighborhood groups to use discretionary review and other process tools to kill housing projects.",
    mission_statement: nil,
    core_issues: %w[housing zoning],
    policy_positions: {
      "housing" => "Use process to block housing projects"
    },
    region: "sf",
    group_type: "coalition",
    gl_affinity_score: -80
  },
  {
    name: "CCDC (Chinatown Community Development Center)",
    slug: "ccdc",
    description: "Progressive development organization in Chinatown.",
    mission_statement: nil,
    core_issues: %w[housing],
    region: "sf",
    group_type: "nonprofit",
    gl_affinity_score: -75
  },
  {
    name: "United Educators of San Francisco (UESF)",
    slug: "uesf",
    description: "Teachers union that opposes merit-based reforms and school board accountability. Consistently prioritizes union interests over student outcomes.",
    mission_statement: nil,
    core_issues: %w[education],
    policy_positions: {
      "education" => "Oppose merit-based reforms and accountability"
    },
    region: "sf",
    group_type: "advocacy",
    gl_affinity_score: -75
  },
  {
    name: "Rose Pak Asian American Club",
    slug: "rose-pak-club",
    description: "Progressive club that favors social services over policing. Leadership sharply differs from moderate CADC positions.",
    mission_statement: nil,
    core_issues: %w[public_safety],
    policy_positions: {
      "public_safety" => "Favor social services over policing"
    },
    region: "sf",
    group_type: "party_club",
    gl_affinity_score: -70
  },

  # ============================================
  # MODERATE OPPOSITION (-50 to -74)
  # ============================================

  {
    name: "SF Rising",
    slug: "sf-rising",
    description: "Progressive organizing coalition focused on tenant and worker issues.",
    mission_statement: nil,
    core_issues: %w[housing],
    region: "sf",
    group_type: "coalition",
    gl_affinity_score: -65
  },
  {
    name: "MEDA (Mission Economic Development Agency)",
    slug: "meda",
    description: "Builds affordable housing but consistently aligns with anti-gentrification activists opposing any market-rate development in the Mission District.",
    mission_statement: nil,
    core_issues: %w[housing affordability],
    policy_positions: {
      "housing" => "Oppose market-rate in Mission, only support 100% affordable"
    },
    region: "sf",
    group_type: "nonprofit",
    gl_affinity_score: -60
  },
  {
    name: "SF Berniecrats",
    slug: "sf-berniecrats",
    description: "Progressive caucus aligned with Bernie Sanders politics and DSA positions.",
    mission_statement: nil,
    core_issues: %w[democratic_party],
    region: "sf",
    group_type: "party_club",
    gl_affinity_score: -60
  },
  {
    name: "Senior and Disability Action",
    slug: "senior-disability-action",
    description: "Advocacy organization that often aligns with anti-development positions.",
    mission_statement: nil,
    core_issues: %w[housing],
    region: "sf",
    group_type: "advocacy",
    gl_affinity_score: -55
  },
  {
    name: "Harvey Milk LGBTQ Democratic Club",
    slug: "harvey-milk-club",
    description: "Progressive LGBTQ Democratic club known for far-left endorsements.",
    mission_statement: nil,
    core_issues: %w[democratic_party],
    region: "sf",
    group_type: "party_club",
    gl_affinity_score: -50
  },

  # ============================================
  # JUNE 2026 VOTER GUIDE ENDORSER ORGS
  # Added so the voter-guide chip rendering can resolve every endorser_slug
  # cited in db/seeds/elections/june-2026-ca-primary.json. Logos use Google's
  # favicon service for fast, reliable hosting; can swap for hi-res SVGs later.
  # ============================================

  {
    name: "SPUR",
    slug: "spur",
    description: "San Francisco Bay Area Planning and Urban Research Association — a century-old urban policy think tank covering SF, San Jose, and Oakland. Endorses on ballot measures only.",
    mission_statement: "Promote good planning and good government through research, education, and advocacy.",
    core_issues: %w[housing transit governance],
    website_url: "https://www.spur.org",
    logo_url: "/partners/spur.svg",
    accent_color: "#d97706",
    region: "bay_area",
    group_type: "advocacy",
    gl_affinity_score: 70
  },
  {
    name: "Bay Area Council",
    slug: "bay-area-council",
    description: "The business community's primary regional policy voice. Pro-growth, pro-housing, pro-infrastructure.",
    mission_statement: nil,
    core_issues: %w[housing economy infrastructure],
    website_url: "https://www.bayareacouncil.org",
    logo_url: "/partners/bay-area-council.png",
    accent_color: "#0369a1",
    region: "bay_area",
    group_type: "advocacy",
    gl_affinity_score: 70
  },
  {
    name: "21st Century Alliance",
    slug: "21st-century-alliance",
    description: "Moderate political infrastructure backing pragmatic, pro-public-safety candidates in San Francisco.",
    mission_statement: nil,
    core_issues: %w[public_safety housing governance],
    website_url: "https://www.21stcenturyalliance.org",
    logo_url: "https://www.google.com/s2/favicons?domain=21stcenturyalliance.org&sz=128",
    accent_color: "#7c3aed",
    region: "sf",
    group_type: "pac",
    gl_affinity_score: 70
  },
  {
    name: "CalMatters",
    slug: "calmatters",
    description: "Nonprofit, nonpartisan California newsroom covering state policy, housing, education, and accountability journalism.",
    mission_statement: nil,
    core_issues: %w[journalism governance accountability],
    website_url: "https://calmatters.org",
    logo_url: "https://www.google.com/s2/favicons?domain=calmatters.org&sz=128",
    accent_color: "#0F4C81",
    region: "california",
    group_type: "nonprofit",
    gl_affinity_score: 60
  },
  {
    name: "SF Realtors",
    slug: "realtors-sf",
    description: "San Francisco Association of Realtors. 4,000+ real estate professionals; pro-property-rights, pro-housing, anti-excessive-regulation.",
    mission_statement: nil,
    core_issues: %w[housing property_rights],
    website_url: "https://my.sfrealtors.com/",
    logo_url: "https://www.google.com/s2/favicons?domain=sfrealtors.com&sz=128",
    accent_color: "#9333ea",
    region: "sf",
    group_type: "advocacy",
    gl_affinity_score: 65
  },
  {
    name: "BAJC-Action",
    slug: "bajc",
    description: "Bay Area Jewish Coalition Action. Bipartisan grassroots group founded after October 7, 2023. Combats antisemitism through civic engagement.",
    mission_statement: "Combat antisemitism and ensure Jewish/Israeli American safety in the Bay Area.",
    core_issues: %w[public_safety antisemitism community_safety],
    website_url: "https://bajc.unitedvote.net",
    logo_url: "https://bajc.unitedvote.net/images/bajc/logo.png",
    accent_color: "#0284c7",
    region: "bay_area",
    group_type: "advocacy",
    gl_affinity_score: 75
  },
  {
    name: "Abundance Network",
    slug: "abundance-network",
    description: "Statewide network electing pro-housing, pro-transit, pro-abundance candidates across California.",
    mission_statement: nil,
    core_issues: %w[housing transit abundance],
    website_url: "https://abundancenetwork.org",
    logo_url: "/partners/abundance-network.jpeg",
    accent_color: "#B45309",
    region: "california",
    group_type: "advocacy",
    gl_affinity_score: 75
  },
  {
    name: "Hindu United Vote",
    slug: "hindu-united-vote",
    description: "Bay Area Hindu American voter coalition; partners with BAJC on community safety and civic engagement.",
    mission_statement: nil,
    core_issues: %w[community_safety civic_engagement],
    website_url: "https://hindu.unitedvote.net",
    logo_url: "https://hindu.unitedvote.net/images/bahindus/logo.png",
    accent_color: "#f97316",
    region: "bay_area",
    group_type: "advocacy",
    gl_affinity_score: 70
  },
  {
    name: "Govern For California",
    slug: "govern-for-california",
    description: "Political philanthropy founded by David Crane to counter special-interest influence on California's state and local governments. Supports aligned reform organizations and surfaces transparency on tax, budget, and ballot-measure proposals.",
    mission_statement: "Counter special interest influence and support like-minded organizations.",
    core_issues: %w[governance budget transparency],
    website_url: "https://www.governforcalifornia.org",
    logo_url: "/partners/govern-for-california.jpg",
    accent_color: "#F4B942",
    region: "california",
    group_type: "advocacy",
    gl_affinity_score: 70
  },
  {
    name: "New California Coalition",
    slug: "new-california-coalition",
    description: "Non-partisan civic action movement building 'California's new political center.' Movement-building over candidate endorsement.",
    mission_statement: nil,
    core_issues: %w[governance economy],
    website_url: "https://www.newcaliforniacoalition.org",
    logo_url: "https://www.google.com/s2/favicons?domain=newcaliforniacoalition.org&sz=128",
    accent_color: "#0891b2",
    region: "california",
    group_type: "advocacy",
    gl_affinity_score: 65
  },
  {
    name: "Association for the Advancement of Asians",
    slug: "advancing-asians",
    description: "Civic engagement group that issues data-driven Accountability Report Cards grading California candidates on Public Safety, Public Education, and Economic Development.",
    mission_statement: "Hold elected officials accountable through transparent grading on the issues that matter most to AAPI communities.",
    core_issues: %w[public_safety public_education economic_development],
    website_url: "https://www.advancingasians.org/reports.html",
    logo_url: "/partners/advancing-asians.png",
    accent_color: "#1E3A8A",
    region: "bay_area",
    group_type: "advocacy",
    gl_affinity_score: 70
  }
]

puts "Creating/updating organizations..."

organizations.each do |org_data|
  org = Organization.find_or_initialize_by(slug: org_data[:slug])
  org.assign_attributes(org_data.except(:core_issues, :url_patterns))

  # Handle core_issues separately to ensure it's set correctly
  org.core_issues = org_data[:core_issues] || []

  # Handle url_patterns separately
  org.url_patterns = org_data[:url_patterns] || []

  if org.save
    affinity_label = case org.gl_affinity_score
    when 75..100 then "[STRONG ALLY]"
    when 50..74 then "[ALIGNED]"
    when 25..49 then "[WEAK ALLY]"
    when 0..24 then "[NEUTRAL]"
    when -49..-1 then "[OPPOSED]"
    when -100..-50 then "[STRONG OPP]"
    end
    puts "  ✓ #{org.name} (#{org.gl_affinity_score}) #{affinity_label}"
  else
    puts "  ✗ #{org.name}: #{org.errors.full_messages.join(', ')}"
  end
end

ally_count = Organization.allies.count
opposition_count = Organization.opposition.count
puts "\nDone! #{Organization.count} organizations in database."
puts "  - #{ally_count} allies (will be recommended)"
puts "  - #{opposition_count} opposition (tracked, never recommended)"
