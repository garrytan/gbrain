module ElectionsHelper
  # Voter-guide partner orgs whose endorsements appear on /elections.
  # Display ordering + labels live here (a view concern). The methodology
  # bullets now live on Organization#bullets (DB) so they're editable via
  # the ChangeSet bridge — see methodology.html.erb.
  def voter_guide_partners
    [
      { slug: "realtors-sf", label: "SF Realtors (San Francisco Association of Realtors)" },
      { slug: "sf-dccc", label: "SF Dem CC (San Francisco Democratic County Central Committee)" },
      { slug: "abundance-network", label: "the Abundance Network" },
      { slug: "ca-yimby", label: "YIMBY California" },
      { slug: "calmatters", label: "CalMatters" },
      { slug: "bajc", label: "BAJC-Action (Bay Area Jewish Coalition Action)" },
      { slug: "spur", label: "SPUR" },
      { slug: "bay-area-council", label: "Bay Area Council" },
      { slug: "21st-century-alliance", label: "21st Century Alliance" },
      { slug: "connectedsf", label: "ConnectedSF" },
      { slug: "ed-lee-democratic-club", label: "Ed Lee Democratic Club" },
      { slug: "hindu-united-vote", label: "Bay Area Hindus United Vote" },
      { slug: "united-democratic-club", label: "United Democratic Club" },
      { slug: "govern-for-california", label: "Govern For California" },
      { slug: "advancing-asians", label: "Association for the Advancement of Asians (AAA)" },
      { slug: "thrive-la", label: "Thrive LA" },
      { slug: "vibrant-la", label: "Vibrant LA" },
      { slug: "sv-biz-pac", label: "Silicon Valley Biz PAC" },
      { slug: "eastern-neighborhoods-democratic-club", label: "Eastern Neighborhoods Democratic Club (ENDC)" },
      { slug: "westside-family-democrats", label: "Westside Family Democratic Club" },
      { slug: "chinese-american-democratic-club", label: "Chinese American Democratic Club (CADC)" },
      { slug: "blueprint-sf", label: "Blueprint SF" }
    ]
  end
end
