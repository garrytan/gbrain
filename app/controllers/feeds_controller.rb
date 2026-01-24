class FeedsController < ApplicationController
  before_action :require_authentication

  # POST /feed/load_more
  def load_more
    offset = params[:offset].to_i
    limit = 10

    # Get full feed and slice based on offset
    full_feed = UserFeedService.new(current_user).cached_feed
    items = full_feed[offset, limit] || []

    # Check if there are more items after this batch
    new_offset = offset + items.length
    has_more = full_feed.length > new_offset

    respond_to do |format|
      format.turbo_stream do
        render turbo_stream: [
          # Append new items to the feed
          turbo_stream.append("feed_items", partial: "feeds/feed_items_batch", locals: { items: items }),
          # Replace the load more button with updated offset
          turbo_stream.replace("load_more_container", partial: "feeds/load_more_button", locals: { offset: new_offset, has_more: has_more })
        ]
      end
    end
  end
end
