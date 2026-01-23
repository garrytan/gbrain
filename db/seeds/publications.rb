# Publications seed data
# These are blogs and news sites to crawl for RAG content

puts "Seeding publications..."

publications = [
  {
    name: "GrowSF News",
    slug: "growsf-news",
    root_url: "https://growsf.org/news/",
    source_type: "growsf",
    article_link_selector: "/news/",
    active: true
  },
  {
    name: "GrowSF Pulse",
    slug: "growsf-pulse",
    root_url: "https://growsf.org/pulse/",
    source_type: "growsf",
    article_link_selector: "/pulse/",
    active: true
  },
  {
    name: "GrowSF Research",
    slug: "growsf-research",
    root_url: "https://growsf.org/research/",
    source_type: "growsf",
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
  }
]

publications.each do |attrs|
  pub = Publication.find_or_initialize_by(slug: attrs[:slug])
  pub.assign_attributes(attrs)
  if pub.new_record?
    pub.save!
    puts "  Created: #{pub.name}"
  else
    pub.save!
    puts "  Updated: #{pub.name}"
  end
end

# Migrate any existing content sources to their publications
Publication.find_each do |pub|
  next unless pub.source_type.present?

  # Find content sources that match this publication's URL pattern
  pattern = pub.url_filter_pattern
  next unless pattern.present?

  updated = ContentSource.where(source_type: pub.source_type, publication_id: nil)
                         .where("source_url LIKE ?", "%#{pattern}%")
                         .update_all(publication_id: pub.id)

  puts "  Linked #{updated} existing content sources to #{pub.name}" if updated > 0
end

# Update article counts
Publication.find_each do |pub|
  count = pub.content_sources.count
  pub.update_column(:article_count, count) if pub.article_count != count
end

puts "Publications seeded: #{Publication.count}"
