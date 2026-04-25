# frozen_string_literal: true

# Single source of truth for invalidating per-outlet page caches.
#
# Each outlet has its own variant of every public-page cache (homepage, RSS
# feed, channels index, stories index, post show, story show). Listing pages
# share state across all an outlet's content, so they're cleared en bloc per
# outlet. Show pages belong to exactly ONE outlet (the post/story's newsroom
# determines the outlet), so a single key delete is enough — pass the
# owning outlet_key.
#
#   Outlets::PageCache.invalidate_listings(:homepage)                       # one listing page, all outlets
#   Outlets::PageCache.invalidate_listings(:homepage, :feed)                # subset, all outlets
#   Outlets::PageCache.invalidate_listings                                  # all listing pages, all outlets
#   Outlets::PageCache.invalidate_post_show(slug, outlet_key)               # ONE outlet's post-show cache
#   Outlets::PageCache.invalidate_story_show(story_id, outlet_key)          # ONE outlet's story-show cache
#   Outlets::PageCache.invalidate_all                                       # nuke everything (admin action)
#   Outlets::PageCache.read_key(:homepage)                                  # build a fetch-side key
module Outlets
  module PageCache
    extend self

    # Symbol → base cache key. The actual cache key is "<base>:<outlet_key>".
    PAGES = {
      homepage:       Post::HOMEPAGE_CACHE_KEY,
      feed:           Post::FEED_CACHE_KEY,
      channels_index: Channel::INDEX_CACHE_KEY,
      stories_index:  Story::INDEX_CACHE_KEY
    }.freeze

    # Invalidate one or more listing pages across every outlet.
    # No args → invalidate every listing page.
    def invalidate_listings(*pages)
      pages = PAGES.keys if pages.empty?
      keys = pages.flat_map { |p| outlet_keys(PAGES.fetch(p)) }
      Rails.cache.delete_multi(keys) if keys.any?
    end

    # Invalidate ONE outlet's show-page cache for a post. Caller passes the
    # owning outlet_key (typically `post.newsroom.outlet_module`). Silent
    # no-op if either arg is blank — destroyed records may not have either.
    def invalidate_post_show(slug, outlet_key)
      return if slug.blank? || outlet_key.blank?
      Rails.cache.delete(Post.show_cache_key(slug, outlet_key))
    end

    # Invalidate ONE outlet's show-page cache for a story.
    def invalidate_story_show(story_id, outlet_key)
      return if outlet_key.blank?
      Rails.cache.delete(Story.show_cache_key(story_id, outlet_key))
    end

    # Nuke every per-outlet listing + every published post show + every
    # published story show. Used by the "clear all caches" admin action.
    # This is the one place we deliberately fan out across every outlet,
    # because we don't know which outlet "owns" any given slug/story without
    # a lookup that would defeat the purpose of a fast nuke.
    def invalidate_all
      keys = PAGES.values.flat_map { |k| outlet_keys(k) }
      Permaslug.where(primary: true).joins(:post).where(posts: { status: "published" })
               .pluck(:slug).each do |slug|
        Outlets::Hosted.all.each { |o| keys << Post.show_cache_key(slug, o.outlet_key) }
      end
      Story.published.pluck(:id).each do |id|
        Outlets::Hosted.all.each { |o| keys << Story.show_cache_key(id, o.outlet_key) }
      end
      Rails.cache.delete_multi(keys)
    end

    # READ-side helper for controllers building cache keys to fetch into.
    # Defaults to Current.outlet so request-handling code stays terse.
    def read_key(page, outlet = Current.outlet)
      "#{PAGES.fetch(page)}:#{outlet.outlet_key}"
    end

    private

    def outlet_keys(base_key)
      Outlets::Hosted.all.map { |o| "#{base_key}:#{o.outlet_key}" }
    end
  end
end
