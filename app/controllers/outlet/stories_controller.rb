class Outlet::StoriesController < Outlet::BaseController
  allow_unauthenticated_access

  def index
    @wide_layout = true
    if current_user&.admin?
      load_index_content
    else
      cache_hit = true
      @index_cached = Rails.cache.fetch(Outlets::PageCache.read_key(:stories_index)) do
        cache_hit = false
        load_index_content
        render_to_string(partial: "stories/index_body")
      end
      Rails.logger.info "[CACHE] Stories index #{cache_hit ? 'HIT' : 'MISS'} (#{Current.outlet.outlet_key})"
    end
  end

  def show
    @wide_layout = true
    base = current_user&.admin? ? Story : Story.for_outlet.published
    @story = base.find(params[:id])

    if current_user&.admin?
      load_show_content
    else
      cache_hit = true
      @show_cached = Rails.cache.fetch(Story.show_cache_key(@story.id, Current.outlet.outlet_key)) do
        cache_hit = false
        load_show_content
        render_to_string(partial: "stories/show_body")
      end
      Rails.logger.info "[CACHE] Story show '#{@story.id}' #{cache_hit ? 'HIT' : 'MISS'} (#{Current.outlet.outlet_key})"
    end
  end

  private

  def load_index_content
    @stories = Story.for_outlet.published
      .includes(:channels, representative_post: :featured_content_media)
      .by_latest

    # Orphan posts: published posts not in any story
    story_post_ids = StoryPost.joins(:story).where(stories: { status: "published" }).pluck(:post_id)
    @orphan_posts = Post.for_outlet.published
      .where.not(id: story_post_ids)
      .includes(:featured_content_media)
      .newest_first
  end

  def load_show_content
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
