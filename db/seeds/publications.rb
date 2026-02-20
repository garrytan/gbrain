# Publications seed data
# These are blogs and news sites to crawl for RAG content

puts "Seeding publications..."

# ─────────────────────────────────────────────────────────
# Step 1: Create organizations for news publications
# (find_or_create so it's idempotent with existing org seeds)
# ─────────────────────────────────────────────────────────

news_orgs = [
  { name: "SF Examiner", slug: "sfexaminer", gl_affinity_score: 5 },
  { name: "Mission Local", slug: "missionlocal", gl_affinity_score: -50 },
  { name: "48 Hills", slug: "48hills", gl_affinity_score: -99 },
  { name: "SF Standard", slug: "sfstandard", gl_affinity_score: 30 },
  { name: "California Post", slug: "californiapost", gl_affinity_score: 40 },
  { name: "CalMatters", slug: "calmatters", gl_affinity_score: 10 },
  { name: "SF Chronicle", slug: "sfchronicle", gl_affinity_score: -10 },
  { name: "New York Times", slug: "nytimes", gl_affinity_score: -20 },
  { name: "Washington Post", slug: "washingtonpost", gl_affinity_score: -15 },
  { name: "The New Yorker", slug: "newyorker", gl_affinity_score: -30 },
  { name: "Voice of San Diego", slug: "voice-of-san-diego", gl_affinity_score: 15 },
  { name: "Voice of SF", slug: "voice-of-sf", gl_affinity_score: 40 },
]

news_orgs.each do |org_attrs|
  org = Organization.find_or_initialize_by(slug: org_attrs[:slug])
  org.assign_attributes(org_attrs)
  org.save!
  puts "  Org: #{org.name} (affinity: #{org.gl_affinity_score})"
end

# ─────────────────────────────────────────────────────────
# Step 2: Seed publications
# ─────────────────────────────────────────────────────────

publications = [
  # Existing allied publications
  {
    name: "GrowSF News",
    slug: "growsf-news",
    root_url: "https://growsf.org/news/",
    source_type: "article",
    article_link_selector: "/news/",
    active: true
  },
  {
    name: "GrowSF Pulse",
    slug: "growsf-pulse",
    root_url: "https://growsf.org/pulse/",
    source_type: "article",
    article_link_selector: "/pulse/",
    active: true
  },
  {
    name: "GrowSF Research",
    slug: "growsf-research",
    root_url: "https://growsf.org/research/",
    source_type: "article",
    article_link_selector: "/research/",
    active: true
  },
  {
    name: "SF Blueprint",
    slug: "sf-blueprint",
    root_url: "https://www.sfblueprint.org/blog",
    source_type: "blog_post",
    article_link_selector: "/blog/",
    active: true
  },

  # ─── Our own blog posts ───

  {
    name: "Garry's List",
    slug: "garryslist",
    root_url: "https://garryslist.org/posts",
    source_type: "blog_post",
    active: true,
    affinity_score: 100
  },

  # ─── Server-side (Firecrawl cron) ───

  {
    name: "SF Examiner",
    slug: "sfexaminer",
    root_url: "https://www.sfexaminer.com",
    source_type: "article",
    scraper_type: "firecrawl",
    article_link_selector: "/news/",
    rss_url: "https://www.sfexaminer.com/feed/",
    max_articles_per_sync: 50,
    active: true,
    _org_slug: "sfexaminer"
  },
  {
    name: "Mission Local",
    slug: "missionlocal",
    root_url: "https://missionlocal.org",
    source_type: "article",
    scraper_type: "firecrawl",
    article_link_selector: "/20",
    rss_url: "https://missionlocal.org/feed/",
    max_articles_per_sync: 30,
    active: true,
    _org_slug: "missionlocal"
  },
  {
    name: "48 Hills",
    slug: "48hills",
    root_url: "https://48hills.org",
    source_type: "article",
    scraper_type: "firecrawl",
    article_link_selector: "/20",
    rss_url: "https://48hills.org/feed/",
    max_articles_per_sync: 30,
    active: true,
    _org_slug: "48hills"
  },
  {
    name: "SF Standard",
    slug: "sfstandard",
    root_url: "https://sfstandard.com",
    source_type: "article",
    scraper_type: "firecrawl",
    article_link_selector: "/20",
    rss_url: "https://sfstandard.com/feed/",
    max_articles_per_sync: 50,
    active: true,
    _org_slug: "sfstandard"
  },
  {
    name: "California Post",
    slug: "californiapost",
    root_url: "https://californiapost.com",
    source_type: "article",
    scraper_type: "firecrawl",
    article_link_selector: "/20",
    max_articles_per_sync: 50,
    active: true,
    _org_slug: "californiapost"
  },
  {
    name: "CalMatters",
    slug: "calmatters",
    root_url: "https://calmatters.org",
    source_type: "article",
    scraper_type: "firecrawl",
    article_link_selector: "/20",
    rss_url: "https://calmatters.org/feed/",
    max_articles_per_sync: 30,
    active: true,
    _org_slug: "calmatters"
  },

  # ─── OpenClaw (paywalled, API submissions) ───

  {
    name: "SF Chronicle",
    slug: "sfchronicle",
    root_url: "https://www.sfchronicle.com",
    source_type: "article",
    scraper_type: "api",
    article_link_selector: "/article/",
    max_articles_per_sync: 0,
    active: true,
    _org_slug: "sfchronicle"
  },
  {
    name: "New York Times",
    slug: "nytimes",
    root_url: "https://www.nytimes.com",
    source_type: "article",
    scraper_type: "api",
    article_link_selector: "/20",
    max_articles_per_sync: 0,
    active: true,
    _org_slug: "nytimes"
  },
  {
    name: "Washington Post",
    slug: "washingtonpost",
    root_url: "https://www.washingtonpost.com",
    source_type: "article",
    scraper_type: "api",
    article_link_selector: "/20",
    max_articles_per_sync: 0,
    active: true,
    _org_slug: "washingtonpost"
  },
  {
    name: "The New Yorker",
    slug: "newyorker",
    root_url: "https://www.newyorker.com",
    source_type: "article",
    scraper_type: "api",
    article_link_selector: "/20",
    max_articles_per_sync: 0,
    active: true,
    _org_slug: "newyorker"
  },
  {
    name: "Voice of San Diego",
    slug: "voice-of-san-diego",
    root_url: "https://voiceofsandiego.org",
    source_type: "article",
    scraper_type: "firecrawl",
    article_link_selector: "/20",
    max_articles_per_sync: 30,
    active: false,
    _org_slug: "voice-of-san-diego"
  },
  {
    name: "Voice of SF",
    slug: "voice-of-sf",
    root_url: "https://thevoicesf.org",
    source_type: "article",
    scraper_type: "firecrawl",
    rss_url: "https://thevoicesf.org/feed/",
    max_articles_per_sync: 30,
    active: true,
    _org_slug: "voice-of-sf"
  }
]

publications.each do |attrs|
  org_slug = attrs.delete(:_org_slug)
  pub = Publication.find_or_initialize_by(slug: attrs[:slug])
  pub.assign_attributes(attrs)

  if org_slug
    org = Organization.find_by(slug: org_slug)
    pub.organization = org if org
  end

  if pub.new_record?
    pub.save!
    puts "  Created: #{pub.name}#{org_slug ? " (org: #{org_slug})" : ""}"
  else
    pub.save!
    puts "  Updated: #{pub.name}"
  end
end

# Migrate any existing content sources to their publications
# Match by root_url domain instead of source_type to avoid mismatches
Publication.find_each do |pub|
  next unless pub.root_url.present?

  domain = URI.parse(pub.root_url).host rescue next
  next unless domain.present?

  updated = ContentSource.where(publication_id: nil)
                         .where("source_url LIKE ?", "%#{domain}%")
                         .update_all(publication_id: pub.id)

  puts "  Linked #{updated} existing content sources to #{pub.name}" if updated > 0
end

# Link blog posts specifically to Garry's List publication
gl_pub = Publication.find_by(slug: "garryslist")
if gl_pub
  linked = ContentSource.where(source_type: "blog_post", publication_id: nil)
    .update_all(publication_id: gl_pub.id)
  puts "  Linked #{linked} blog posts to Garry's List" if linked > 0
end

# Update article counts
Publication.find_each do |pub|
  count = pub.content_sources.count
  pub.update_column(:article_count, count) if pub.article_count != count
end

puts "Publications seeded: #{Publication.count}"
