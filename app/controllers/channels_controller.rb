class ChannelsController < ApplicationController
  allow_unauthenticated_access

  CHANNELS_INDEX_CACHE_KEY = "channels_index_body".freeze

  def index
    if current_user&.admin?
      load_channels_content
    else
      cache_hit = true
      @channels_cached = Rails.cache.fetch(CHANNELS_INDEX_CACHE_KEY) do
        cache_hit = false
        load_channels_content
        render_to_string(partial: "channels/index_body")
      end
      Rails.logger.info "[CACHE] Channels index #{cache_hit ? 'HIT' : 'MISS'}"
    end
  end

  private

  def load_channels_content
    # Get channels with published post counts in a single query (no N+1)
    @channels = Channel.real.active
      .left_joins(:posts)
      .select("channels.*, COUNT(CASE WHEN posts.status = 'published' THEN 1 END) AS published_posts_count")
      .group("channels.id")
      .order("published_posts_count DESC, channels.display_name ASC")

    # Group by channel type
    @channels_by_type = @channels.group_by(&:channel_type)

    # Preload recent posts for all channels in 2 queries (not 50+)
    channel_ids = @channels.map(&:id)
    if channel_ids.any?
      recent_posts = Post.published.newest_first
        .joins(:post_classifications)
        .where(post_classifications: { channel_id: channel_ids })
        .includes(:featured_content_media)
        .select("posts.*, post_classifications.channel_id AS _channel_id")

      @recent_posts_by_channel = recent_posts.group_by { |p| p._channel_id }.transform_values { |posts| posts.first(4) }
    else
      @recent_posts_by_channel = {}
    end
  end
end
