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
  PROJECT_ID = "oTIFT0ZjuHtkTe6hqaqyRxl75nvidJYFXWdRchXu9Sq".freeze

  def initialize
    @api_key = Rails.application.credentials.dig(:posthog, :api_key)
  end

  # Test PostHog API connectivity
  # Raises on failure, returns true on success
  def test_connection!
    raise "PostHog API key not configured" unless @api_key.present?

    log "[PosthogViewSyncService].test_connection! - testing API connectivity"

    # Simple test: query recent events
    response = make_request("/api/projects/#{PROJECT_ID}/insights/trend", {
      events: [{ id: "$pageview", math: "total" }],
      date_from: "-1d"
    })

    if response[:results]
      log "[PosthogViewSyncService].test_connection! - success"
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

      # Update each published post
      Post.published.find_each do |post|
        slug = post.slug
        unless slug.present?
          results[:skipped] += 1
          next
        end

        begin
          all_time = all_time_views[slug] || 0
          seven_day = seven_day_views[slug] || 0

          post.update!(
            view_count: all_time,
            view_count_7d: seven_day,
            view_count_synced_at: Time.current
          )
          results[:success] += 1
        rescue => e
          results[:failed] += 1
          results[:errors] << { post_id: post.id, slug: slug, error: e.message }
          log "[PosthogViewSyncService].sync_all - ERROR post #{post.id}: #{e.message}"
        end
      end
    end

    # Invalidate homepage cache after sync
    Rails.cache.delete("homepage_fragment")
    log "[PosthogViewSyncService].sync_all - homepage cache invalidated"

    log_summary(results)
    results
  end

  private

  # Fetch pageviews grouped by /posts/* URL, returns hash of slug => count
  def fetch_pageviews_by_slug(period:)
    date_from = case period
    when :all_time then "-365d"  # PostHog max is typically 365 days
    when :last_7_days then "-7d"
    else "-7d"
    end

    # Use HogQL to query pageviews grouped by URL
    # This is more efficient than querying per-post
    query = <<~SQL
      SELECT
        replaceRegexpOne(properties.$current_url, '^https?://[^/]+/posts/([^/?#]+).*$', '\\\\1') AS slug,
        count() AS views
      FROM events
      WHERE event = '$pageview'
        AND properties.$current_url LIKE '%/posts/%'
        AND timestamp >= now() - INTERVAL #{date_from.sub('-', '')}
      GROUP BY slug
      ORDER BY views DESC
    SQL

    response = make_request("/api/projects/#{PROJECT_ID}/query", {
      query: { kind: "HogQLQuery", query: query }
    })

    # Parse response into slug => count hash
    results = {}
    if response[:results]
      response[:results].each do |row|
        slug, count = row
        results[slug] = count.to_i if slug.present? && !slug.include?("/")
      end
    end

    results
  rescue => e
    log "[PosthogViewSyncService].fetch_pageviews_by_slug - ERROR: #{e.message}"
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
