class Outlet::ChannelsController < Outlet::BaseController
  allow_unauthenticated_access

  def index
    if current_user&.admin?
      load_channels_content
    else
      cache_hit = true
      @channels_cached = Rails.cache.fetch(Outlets::PageCache.read_key(:channels_index)) do
        cache_hit = false
        load_channels_content
        render_to_string(partial: "channels/index_body")
      end
      Rails.logger.info "[CACHE] Channels index #{cache_hit ? 'HIT' : 'MISS'} (#{Current.outlet.outlet_key})"
    end
  end

  private

  def load_channels_content
    # Channels in the current outlet's newsroom, with published-post counts
    # (single query, no N+1).
    @channels = Channel.for_outlet.real.active
      .left_joins(:posts)
      .select("channels.*, COUNT(CASE WHEN posts.status = 'published' THEN 1 END) AS published_posts_count")
      .group("channels.id")
      .order("published_posts_count DESC, channels.display_name ASC")

    # Group by channel type
    @channels_by_type = @channels.group_by(&:channel_type)

    @recent_posts_by_channel = Channel.recent_posts_by_channel(@channels.map(&:id), limit: 4)
  end
end
