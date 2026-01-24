class UserFeedService
  CACHE_TTL = 1.hour
  CACHE_VERSION = "v1"

  def initialize(user)
    @user = user
  end

  def cached_feed
    Rails.cache.fetch(cache_key, expires_in: CACHE_TTL) do
      generate_and_process_feed
    end
  end

  def refresh!
    Rails.cache.delete(cache_key)
    cached_feed
  end

  # Invalidate cache without regenerating (for background invalidation)
  def self.invalidate_cache(user)
    return unless user
    Rails.cache.delete("feed:user:#{user.id}:#{CACHE_VERSION}")
    Rails.logger.info("[UserFeedService] Invalidated feed cache for user #{user.id}")
  end

  private

  def cache_key
    "feed:user:#{@user.id}:#{CACHE_VERSION}"
  end

  def generate_and_process_feed
    raw = FeedGeneratorAgent.new(@user).generate
    process_feed_items(raw[:feed_items] || [])
  end

  def process_feed_items(items)
    items.filter_map do |item|
      process_item(item)
    end
  end

  def process_item(item)
    case item[:type]
    when "explainer"
      item[:explainer_html] = render_markdown(item[:explainer_markdown])
      item[:bundle] = ContentBundle.find_by(id: item[:bundle_id])
      item
    when "blog_post"
      item[:post] = Post.find_by(id: item[:post_id])
      item[:post] ? item : nil
    else
      item
    end
  end

  def render_markdown(text)
    return "" if text.blank?

    renderer = Redcarpet::Render::HTML.new(
      hard_wrap: true,
      link_attributes: { target: "_blank", rel: "noopener" }
    )

    markdown = Redcarpet::Markdown.new(renderer,
      autolink: true,
      tables: true,
      fenced_code_blocks: true,
      strikethrough: true,
      no_intra_emphasis: true
    )

    markdown.render(text).html_safe
  end
end
