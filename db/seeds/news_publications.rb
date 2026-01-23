# News Publications Seed Data
# Run with: rails runner db/seeds/news_publications.rb
#
# These are news publications we crawl regularly for content.
# Publications linked to organizations inherit affinity scores.

puts "Creating/updating news publications..."

news_publications = [
  {
    name: "SF Standard",
    slug: "sf-standard",
    root_url: "https://sfstandard.com",
    source_type: "news",
    organization_slug: nil,  # Neutral news source
    url_filter: "/politics/",  # Focus on politics section
    active: true
  },
  {
    name: "Voice of San Diego",
    slug: "voice-of-san-diego",
    root_url: "https://voiceofsandiego.org",
    source_type: "news",
    organization_slug: nil,
    active: true
  },
  {
    name: "SF Examiner",
    slug: "sf-examiner",
    root_url: "https://www.sfexaminer.com",
    source_type: "news",
    organization_slug: nil,
    url_filter: "/news/",
    active: true
  },
  {
    name: "Mission Local",
    slug: "mission-local",
    root_url: "https://missionlocal.org",
    source_type: "news",
    organization_slug: nil,
    active: true
  },
  {
    name: "48 Hills",
    slug: "48-hills",
    root_url: "https://48hills.org",
    source_type: "news",
    organization_slug: nil,  # Tracks progressive perspective
    active: false  # Start disabled, can enable later
  },
  {
    name: "GrowSF News",
    slug: "growsf-news",
    root_url: "https://growsf.org/news",
    source_type: "growsf",
    organization_slug: "growsf",
    active: true
  }
]

news_publications.each do |pub_data|
  org = if pub_data[:organization_slug]
    Organization.find_by(slug: pub_data[:organization_slug])
  end

  pub = Publication.find_or_initialize_by(slug: pub_data[:slug])
  pub.assign_attributes(
    name: pub_data[:name],
    root_url: pub_data[:root_url],
    source_type: pub_data[:source_type],
    organization: org,
    active: pub_data[:active]
  )

  # Set URL filter if provided
  if pub_data[:url_filter]
    pub.crawl_notes ||= {}
    pub.crawl_notes["url_filter"] = pub_data[:url_filter]
  end

  if pub.save
    org_tag = org ? " [#{org.name}, affinity: #{org.gl_affinity_score}]" : " [neutral]"
    status = pub.active? ? "✓" : "○"
    puts "  #{status} #{pub.name}#{org_tag}"
  else
    puts "  ✗ #{pub_data[:name]}: #{pub.errors.full_messages.join(', ')}"
  end
end

puts "\nDone! #{Publication.count} publications in database."
puts "  - #{Publication.active.count} active"
puts "  - #{Publication.where(source_type: 'news').count} news sources"
