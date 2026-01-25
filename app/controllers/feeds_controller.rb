class FeedsController < ApplicationController
  before_action :require_authentication

  # POST /feed/load_more
  def load_more
    offset = params[:offset].to_i
    limit = 10

    posts = Post.published.order(Arel.sql("COALESCE(display_date, published_at) DESC")).offset(offset).limit(limit + 1)
    has_more = posts.length > limit
    posts = posts.first(limit)

    new_offset = offset + posts.length

    respond_to do |format|
      format.turbo_stream do
        render turbo_stream: [
          turbo_stream.append("feed_items", partial: "feeds/posts_batch", locals: { posts: posts }),
          turbo_stream.replace("load_more_container", partial: "feeds/load_more_button", locals: { offset: new_offset, has_more: has_more })
        ]
      end
    end
  end
end
