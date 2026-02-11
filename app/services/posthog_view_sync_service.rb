# Service to sync page view counts from PostHog to Posts
#
# Usage:
#   PosthogViewSyncService.new.sync_all
#   PosthogViewSyncService.new.test_connection!
#
# Credentials needed (rails credentials:edit):
#   posthog:
#     api_key: phx_xxx  # Project API key from PostHog Settings → API Keys
#
class PosthogViewSyncService
  include VerboseLogging

  API_BASE = "https://us.i.posthog.com".freeze
  PROJECT_ID = "301850".freeze

  def initialize
    @api_key = Rails.application.credentials.dig(:posthog, :api_key)
  end

  # Test PostHog API connectivity
  # Raises on failure, returns true on success
  def test_connection!
    raise "PostHog API key not configured" unless @api_key.present?

    log "[PosthogViewSyncService].test_connection! - testing API connectivity"

    # Simple test: count recent pageviews via HogQL
    response = make_request("/api/projects/#{PROJECT_ID}/query", {
      query: { kind: "HogQLQuery", query: "SELECT count() FROM events WHERE event = '$pageview' AND timestamp >= now() - INTERVAL 1 DAY" }
    })

    if response[:results]
      count = response[:results]&.first&.first || 0
      log "[PosthogViewSyncService].test_connection! - success (#{count} pageviews in last 24h)"
      true
    else
      raise "Unexpected response format: #{response.inspect}"
    end
  end

  # Sync view counts for all published posts
  # Returns hash with :success, :failed, :errors counts
  def sync_all
    raise "PostHog API key not configured" unless @api_key.present?

    results = { success: 0, failed: 0, skipped: 0, errors: [] }
    log "[PosthogViewSyncService].sync_all - starting sync"

    # Batch fetch all pageviews in 2 API calls
    indent do
      log "[PosthogViewSyncService].sync_all - fetching all-time views"
      all_time_views = fetch_pageviews_by_slug(period: :all_time)
      log "[PosthogViewSyncService].sync_all - found #{all_time_views.size} slugs with all-time data"

      log "[PosthogViewSyncService].sync_all - fetching 7-day views"
      seven_day_views = fetch_pageviews_by_slug(period: :last_7_days)
      log "[PosthogViewSyncService].sync_all - found #{seven_day_views.size} slugs with 7-day data"

      log "[PosthogViewSyncService].sync_all - fetching all-time avg time on page"
      avg_time_all = fetch_median_time_on_page_by_slug(period: :all_time)
      log "[PosthogViewSyncService].sync_all - found #{avg_time_all.size} slugs with all-time time-on-page data"

      log "[PosthogViewSyncService].sync_all - fetching 7-day avg time on page"
      avg_time_7d = fetch_median_time_on_page_by_slug(period: :last_7_days)
      log "[PosthogViewSyncService].sync_all - found #{avg_time_7d.size} slugs with 7-day time-on-page data"

      # Bail if all API calls returned empty — likely an API outage
      if all_time_views.empty? && seven_day_views.empty? && avg_time_all.empty? && avg_time_7d.empty?
        log "[PosthogViewSyncService].sync_all - WARNING: all 4 API calls returned empty, skipping sync"
        results[:errors] << { error: "All PostHog API calls returned empty — possible API outage" }
        return results
      end

      # Update each published post
      Post.published.find_each do |post|
        slug = post.slug
        unless slug.present?
          results[:skipped] += 1
          next
        end

        begin
          updates = { view_count_synced_at: Time.current }
          updates[:view_count] = all_time_views[slug] if all_time_views.key?(slug)
          updates[:view_count_7d] = seven_day_views[slug] if seven_day_views.key?(slug)
          updates[:median_time_on_page] = avg_time_all[slug] if avg_time_all.key?(slug)
          updates[:median_time_on_page_7d] = avg_time_7d[slug] if avg_time_7d.key?(slug)

          post.update!(updates)
          results[:success] += 1
        rescue => e
          results[:failed] += 1
          results[:errors] << { post_id: post.id, slug: slug, error: e.message }
          log "[PosthogViewSyncService].sync_all - ERROR post #{post.id}: #{e.message}"
        end
      end
    end

    # Invalidate homepage cache after sync (defense-in-depth; callbacks also handle this)
    Rails.cache.delete(Post::HOMEPAGE_CACHE_KEY)
    log "[PosthogViewSyncService].sync_all - homepage cache invalidated"

    log_summary(results)
    results
  end

  private

  # Fetch pageviews grouped by /posts/* URL, returns hash of slug => count
  def fetch_pageviews_by_slug(period:)
    days = case period
    when :all_time then 365
    when :last_7_days then 7
    else 7
    end

    # Query pageviews grouped by URL, extract slugs in Ruby
    query = <<~SQL
      SELECT
        properties.$current_url AS url,
        count() AS views
      FROM events
      WHERE event = '$pageview'
        AND properties.$current_url LIKE '%/posts/%'
        AND timestamp >= now() - INTERVAL #{days} DAY
      GROUP BY url
      ORDER BY views DESC
    SQL

    response = make_request("/api/projects/#{PROJECT_ID}/query", {
      query: { kind: "HogQLQuery", query: query }
    })

    # Parse response: extract slug from URL, aggregate counts per slug
    results = Hash.new(0)
    if response[:results]
      response[:results].each do |row|
        url, count = row
        next unless url.present?
        slug = url.to_s[%r{/posts/([^/?#]+)}, 1]
        results[slug] += count.to_i if slug.present?
      end
    end

    results
  rescue => e
    log "[PosthogViewSyncService].fetch_pageviews_by_slug - ERROR: #{e.message}"
    {}
  end

  # Fetch average time on page (seconds) from $pageleave events
  def fetch_median_time_on_page_by_slug(period: :last_7_days)
    days = case period
    when :all_time then 365
    when :last_7_days then 7
    else 7
    end

    query = <<~SQL
      SELECT
        properties.$current_url AS url,
        median(properties.$prev_pageview_duration) AS median_seconds
      FROM events
      WHERE event = '$pageleave'
        AND properties.$current_url LIKE '%/posts/%'
        AND properties.$prev_pageview_duration > 0
        AND properties.$prev_pageview_duration < 1800
        AND timestamp >= now() - INTERVAL #{days} DAY
      GROUP BY url
    SQL

    response = make_request("/api/projects/#{PROJECT_ID}/query", {
      query: { kind: "HogQLQuery", query: query }
    })

    results = {}
    if response[:results]
      response[:results].each do |row|
        url, median_seconds = row
        next unless url.present? && median_seconds.present?
        slug = url.to_s[%r{/posts/([^/?#]+)}, 1]
        # Multiple URLs can map to same slug; collect and take median
        if slug.present?
          results[slug] ||= []
          results[slug] << median_seconds.to_f
        end
      end
    end

    # Median across URL variants for same slug
    results.transform_values do |vals|
      sorted = vals.sort
      mid = sorted.size / 2
      (sorted.size.odd? ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2.0).round(1)
    end
  rescue => e
    log "[PosthogViewSyncService].fetch_median_time_on_page_by_slug - ERROR: #{e.message}"
    {}
  end

  def make_request(endpoint, body)
    uri = URI("#{API_BASE}#{endpoint}")
    http = Net::HTTP.new(uri.host, uri.port)
    http.use_ssl = true
    http.read_timeout = 30

    request = Net::HTTP::Post.new(uri)
    request["Authorization"] = "Bearer #{@api_key}"
    request["Content-Type"] = "application/json"
    request.body = body.to_json

    response = http.request(request)

    unless response.is_a?(Net::HTTPSuccess)
      raise "PostHog API error: #{response.code} - #{response.body}"
    end

    JSON.parse(response.body, symbolize_names: true)
  end

  def log_summary(results)
    log "[PosthogViewSyncService].sync_all - complete"
    log "  Success: #{results[:success]}"
    log "  Failed: #{results[:failed]}"
    log "  Skipped (no slug): #{results[:skipped]}"
    if results[:errors].any?
      log "  Errors:"
      results[:errors].first(5).each do |err|
        log "    - Post #{err[:post_id]} (#{err[:slug]}): #{err[:error]}"
      end
      if results[:errors].size > 5
        log "    ... and #{results[:errors].size - 5} more"
      end
    end
  end
end
