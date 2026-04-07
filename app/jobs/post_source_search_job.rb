# frozen_string_literal: true

# Async wrapper for PostSourceFinderService with progressive cache writes.
#
# Writes status updates to Rails.cache for client polling:
#   key: "post_source_search:#{post_id}:#{search_id}"
#
# Status lifecycle:
#   searching → partial (×1-3) → clustering → complete | failed
#
#   NEVER: partial → failed (any results = complete eventually)
#
class PostSourceSearchJob < ApplicationJob
  self.priority = Priority::Admin::Waiting

  CACHE_TTL = 10.minutes

  def perform(post_id, query, search_id)
    post = Post.includes(:channels).find(post_id)
    cache_key = self.class.cache_key(post_id, search_id)

    write_status(cache_key, status: "searching")

    service = PostSourceFinderService.new(post)

    final_result = service.search_progressive!(query: query) do |partial_result, resolved, total|
      status = resolved >= total ? "clustering" : "partial"
      write_status(cache_key,
        status: status,
        result: partial_result,
        providers_resolved: resolved,
        providers_total: total
      )
    end

    write_status(cache_key, status: "complete", result: final_result)
  rescue StandardError => e
    Rails.logger.error("[PostSourceSearchJob] Failed for post=#{post_id} search=#{search_id}: #{e.class}: #{e.message}")
    Rails.logger.error(e.backtrace.first(5).join("\n"))

    write_status(cache_key, status: "failed", error: "#{e.class}: #{e.message}")
  end

  def self.cache_key(post_id, search_id)
    "post_source_search:#{post_id}:#{search_id}"
  end

  private

  def write_status(cache_key, **data)
    Rails.cache.write(cache_key, data, expires_in: CACHE_TTL)
    # Verify the write is immediately readable (cross-process cache debugging)
    verify = Rails.cache.read(cache_key)
    if verify
      Rails.logger.info("[PostSourceSearchJob] Cache WRITE+VERIFY OK: #{cache_key} status=#{data[:status]}")
    else
      Rails.logger.error("[PostSourceSearchJob] Cache WRITE FAILED: #{cache_key} status=#{data[:status]} — wrote but read returned nil!")
    end
  end
end
