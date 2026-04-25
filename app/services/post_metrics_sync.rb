class PostMetricsSync
  include VerboseLogging

  DEFAULT_LOOKBACK_DAYS = 365
  RECENT_LOOKBACK_DAYS = 7
  MIN_TIME_SECONDS = 1
  MAX_TIME_SECONDS = 1800

  def sync_all
    results = { success: 0, failed: 0, skipped: 0, errors: [] }
    log "[PostMetricsSync].sync_all - starting sync from Ahoy"

    indent do
      all_time_views = pageviews_by_slug(days: DEFAULT_LOOKBACK_DAYS)
      log "[PostMetricsSync].sync_all - #{all_time_views.size} slugs with all-time views"

      seven_day_views = pageviews_by_slug(days: RECENT_LOOKBACK_DAYS)
      log "[PostMetricsSync].sync_all - #{seven_day_views.size} slugs with 7-day views"

      all_time_medians = median_time_on_page_by_slug(days: DEFAULT_LOOKBACK_DAYS)
      log "[PostMetricsSync].sync_all - #{all_time_medians.size} slugs with all-time medians"

      seven_day_medians = median_time_on_page_by_slug(days: RECENT_LOOKBACK_DAYS)
      log "[PostMetricsSync].sync_all - #{seven_day_medians.size} slugs with 7-day medians"

      if all_time_views.empty? && seven_day_views.empty? && all_time_medians.empty? && seven_day_medians.empty?
        log "[PostMetricsSync].sync_all - WARNING: no Ahoy data returned, skipping sync"
        results[:errors] << { error: "No Ahoy pageviews found in lookback window" }
        return results
      end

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
          updates[:median_time_on_page] = all_time_medians[slug] if all_time_medians.key?(slug)
          updates[:median_time_on_page_7d] = seven_day_medians[slug] if seven_day_medians.key?(slug)

          post.update!(updates)
          results[:success] += 1
        rescue => e
          results[:failed] += 1
          results[:errors] << { post_id: post.id, slug: slug, error: e.message }
          log "[PostMetricsSync].sync_all - ERROR post #{post.id}: #{e.message}"
        end
      end
    end

    Outlets::PageCache.invalidate_listings(:homepage)
    log "[PostMetricsSync].sync_all - homepage cache invalidated (all outlets)"

    log_summary(results)
    results
  end

  def pageviews_by_slug(days:)
    cutoff = days.days.ago
    Ahoy::Event
      .where(name: "$pageview")
      .where("time >= ?", cutoff)
      .where("properties ->> 'slug' IS NOT NULL")
      .group("properties ->> 'slug'")
      .count
  rescue => e
    log "[PostMetricsSync].pageviews_by_slug - ERROR: #{e.message}"
    {}
  end

  # Infer time-on-page from consecutive $pageview events inside a visit.
  # Uses a SQL window function: for each pageview, take the time delta to the
  # next pageview within the same visit. Clamp to [MIN, MAX] seconds to drop
  # instant bounces and long-idle tabs, then take the median per slug.
  def median_time_on_page_by_slug(days:)
    cutoff = days.days.ago
    conn = Ahoy::Event.connection
    sql = <<~SQL
      WITH pages AS (
        SELECT
          properties ->> 'slug' AS slug,
          EXTRACT(EPOCH FROM (LEAD(time) OVER (PARTITION BY visit_id ORDER BY time) - time)) AS seconds
        FROM ahoy_events
        WHERE name = '$pageview'
          AND time >= #{conn.quote(cutoff)}
          AND properties ->> 'slug' IS NOT NULL
      )
      SELECT
        slug,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY seconds) AS median_seconds
      FROM pages
      WHERE seconds BETWEEN #{MIN_TIME_SECONDS} AND #{MAX_TIME_SECONDS}
      GROUP BY slug
    SQL

    result = {}
    conn.select_rows(sql).each do |slug, median|
      next unless slug.present? && median.present?
      result[slug] = median.to_f.round(1)
    end
    result
  rescue => e
    log "[PostMetricsSync].median_time_on_page_by_slug - ERROR: #{e.message}"
    {}
  end

  private

  def log_summary(results)
    log "[PostMetricsSync].sync_all - complete"
    log "  Success: #{results[:success]}"
    log "  Failed: #{results[:failed]}"
    log "  Skipped (no slug): #{results[:skipped]}"
    if results[:errors].any?
      log "  Errors:"
      results[:errors].first(5).each do |err|
        log "    - Post #{err[:post_id]} (#{err[:slug]}): #{err[:error]}"
      end
      log "    ... and #{results[:errors].size - 5} more" if results[:errors].size > 5
    end
  end
end
