require "http"
require "nokogiri"

class GrowsfScraperService
  BASE_URL = "https://growsf.org"

  class << self
    # Scrape all article URLs from the blog
    def scrape_all_article_urls
      articles = []
      page = 1
      max_pages = 50  # Safety limit

      puts "Scraping GrowSF blog article URLs..."

      loop do
        page_articles = scrape_page(page)
        break if page_articles.empty? || page > max_pages

        articles.concat(page_articles)
        puts "  Page #{page}: found #{page_articles.length} articles"
        page += 1
        sleep 0.5  # Be nice to their servers
      end

      articles.uniq
    end

    # Scrape a single page of the blog listing
    # GrowSF uses /news/ for page 1, /news/2/, /news/3/, etc. for subsequent pages
    def scrape_page(page_num)
      if page_num == 1
        url = "#{BASE_URL}/news/"
      else
        url = "#{BASE_URL}/news/#{page_num}/"
      end

      response = HTTP.follow.get(url)
      return [] unless response.status.success?

      doc = Nokogiri::HTML(response.body.to_s)

      # Extract article links - GrowSF uses /news/YYYY-MM-DD-slug pattern
      doc.css('a[href*="/news/"]').map { |a| a["href"] }.uniq.select do |href|
        # Match pattern like /news/2024-01-15-article-slug (but not /news/2/ pagination)
        href.match?(%r{/news/\d{4}-\d{2}-\d{2}})
      end
    end

    # Scrape a single article's content
    def scrape_article(url_path)
      full_url = url_path.start_with?("http") ? url_path : "#{BASE_URL}#{url_path}"

      response = HTTP.follow.get(full_url)
      return nil unless response.status.success?

      doc = Nokogiri::HTML(response.body.to_s)

      # Remove navigation, footer, etc.
      doc.css("script, style, nav, footer, header, aside").remove

      # Try to find the main content
      main_content = doc.at_css("article, .post-content, .article-content, main")
      content_element = main_content || doc.at_css("body")

      {
        url: full_url,
        title: extract_title(doc),
        content: clean_text(content_element&.text),
        published_at: extract_date_from_url(url_path),
        author: extract_author(doc)
      }
    end

    # Ingest all GrowSF articles into the RAG system. GrowSF is Bay Area
    # civic content — GL territory. Pinned to the GL newsroom because this
    # runs from a rake context with no Current.newsroom.
    def ingest_to_rag
      newsroom = Newsroom.default
      article_urls = scrape_all_article_urls

      puts "Found #{article_urls.length} articles to ingest"

      results = { success: 0, failed: 0, skipped: 0 }

      article_urls.each_with_index do |article_url, index|
        full_url = article_url.start_with?("http") ? article_url : "#{BASE_URL}#{article_url}"

        # Check if already exists (using canonicalized URL)
        if ContentSource.url_exists?(full_url, newsroom: newsroom)
          results[:skipped] += 1
          next
        end

        puts "  [#{index + 1}/#{article_urls.length}] Scraping: #{article_url}"

        begin
          article = scrape_article(article_url)
          next unless article && article[:content].present?

          source = ContentSource.find_or_initialize_by(
            source_url: ContentSource.canonicalize_url(full_url),
            newsroom_id: newsroom.id
          )
          source.assign_attributes(
            source_type: :article,
            title: article[:title],
            raw_content: article[:content],
            author: article[:author],
            published_at: article[:published_at]
          )
          source.save!

          # Ingest into RAG
          if ContentIngestionService.new(source).ingest
            results[:success] += 1
          else
            results[:failed] += 1
          end

          sleep 0.5  # Rate limiting
        rescue => e
          puts "    Error: #{e.message}"
          results[:failed] += 1
        end
      end

      results
    end

    # Ingest a single article by URL. Pinned to GL newsroom (see ingest_to_rag).
    def ingest_article(url)
      newsroom = Newsroom.default
      article = scrape_article(url)
      return nil unless article && article[:content].present?

      source = ContentSource.find_or_initialize_by(
        source_url: ContentSource.canonicalize_url(article[:url]),
        newsroom_id: newsroom.id
      )
      source.assign_attributes(
        source_type: :article,
        title: article[:title],
        raw_content: article[:content],
        author: article[:author],
        published_at: article[:published_at]
      )
      source.save!

      ContentIngestionService.new(source).ingest
      source
    end

    # Refresh all existing GrowSF content
    def refresh_all
      ContentSource.where("source_url LIKE ?", "%growsf.org%").find_each do |source|
        puts "Refreshing: #{source.title}"
        article = scrape_article(source.source_url)

        if article && article[:content].present?
          source.update!(
            raw_content: article[:content],
            last_fetched_at: Time.current
          )
          ContentIngestionService.new(source).ingest
        end

        sleep 0.5
      end
    end

    private

    def extract_title(doc)
      # Try various title patterns
      doc.at_css("h1")&.text&.strip ||
        doc.at_css("title")&.text&.strip&.gsub(/ - GrowSF.*/, "") ||
        "Untitled"
    end

    def extract_author(doc)
      # Try to find author byline
      doc.at_css(".author, .byline, [rel='author']")&.text&.strip ||
        "GrowSF"
    end

    def extract_date_from_url(url)
      # Extract date from URL pattern like /news/2024-01-15-slug
      match = url.match(%r{/news/(\d{4})-(\d{2})-(\d{2})})
      return nil unless match

      Date.new(match[1].to_i, match[2].to_i, match[3].to_i)
    rescue StandardError
      nil
    end

    def clean_text(text)
      return nil unless text
      # Clean up whitespace and normalize
      text.gsub(/\s+/, " ").strip
    end
  end
end
