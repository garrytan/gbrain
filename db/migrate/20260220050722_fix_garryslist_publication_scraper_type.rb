class FixGarryslistPublicationScraperType < ActiveRecord::Migration[8.1]
  def up
    # Our own blog posts are managed internally, not via Firecrawl.
    # Setting to "internal" prevents NewsCrawlJob from wasting Firecrawl credits
    # crawling our own site.
    Publication.where(slug: "garryslist").update_all(scraper_type: "internal")
  end

  def down
    Publication.where(slug: "garryslist").update_all(scraper_type: "firecrawl")
  end
end
