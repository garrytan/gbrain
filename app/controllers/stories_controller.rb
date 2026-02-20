class StoriesController < ApplicationController
  allow_unauthenticated_access

  def index
    @wide_layout = true
    @stories = Story.published
      .includes(:channels, representative_post: :featured_content_media)
      .by_latest

    # Orphan posts: published posts not in any story
    story_post_ids = StoryPost.joins(:story).where(stories: { status: "published" }).pluck(:post_id)
    @orphan_posts = Post.published
      .where.not(id: story_post_ids)
      .includes(:featured_content_media)
      .newest_first
  end

  def show
    @wide_layout = true
    @story = if current_user&.admin?
      Story.find(params[:id])
    else
      Story.published.find(params[:id])
    end
    all_story_posts = @story.story_posts
      .joins(:post).where(posts: { status: "published" })
      .includes(post: [:featured_content_media, :channels])
      .order(Arel.sql("COALESCE(posts.display_date, posts.created_at) DESC"))

    # Put representative post first (hero) if set, then the rest by date
    if @story.representative_post_id
      rep = all_story_posts.detect { |sp| sp.post_id == @story.representative_post_id }
      rest = all_story_posts.reject { |sp| sp.post_id == @story.representative_post_id }
      @story_posts = rep ? [rep] + rest : all_story_posts.to_a
    else
      @story_posts = all_story_posts.to_a
    end
  end
end
