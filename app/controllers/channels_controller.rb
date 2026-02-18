class ChannelsController < ApplicationController
  allow_unauthenticated_access

  def index
    @stories = Story.published
      .includes(:channels, posts: :featured_content_media)
      .by_latest

    # Orphan posts: published posts not in any story
    story_post_ids = StoryPost.joins(:story).where(stories: { status: "published" }).pluck(:post_id)
    @orphan_posts = Post.published
      .where.not(id: story_post_ids)
      .includes(:featured_content_media)
      .newest_first
  end
end
