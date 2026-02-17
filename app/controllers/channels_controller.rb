class ChannelsController < ApplicationController
  allow_unauthenticated_access

  def index
    # Get channels with published post counts in a single query (no N+1)
    @channels = Channel.real.active
      .left_joins(:posts)
      .select("channels.*, COUNT(CASE WHEN posts.status = 'published' THEN 1 END) AS published_posts_count")
      .group("channels.id")
      .order("published_posts_count DESC, channels.display_name ASC")

    # Group by channel type
    @channels_by_type = @channels.group_by(&:channel_type)
  end
end
