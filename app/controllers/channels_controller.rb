class ChannelsController < ApplicationController
  allow_unauthenticated_access

  def index
    # Get channels ordered by post count, excluding system channels
    @channels = Channel.real.active
      .left_joins(:posts)
      .group("channels.id")
      .order("COUNT(posts.id) DESC, channels.display_name ASC")
      .includes(:posts)

    # Group by channel type
    @channels_by_type = @channels.group_by(&:channel_type)
  end
end
