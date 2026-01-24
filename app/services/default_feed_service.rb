class DefaultFeedService
  CACHE_TTL = 4.hours
  CACHE_KEY = "feed:default:v1"

  def self.cached_feed
    Rails.cache.fetch(CACHE_KEY, expires_in: CACHE_TTL) do
      new.generate_and_process_feed
    end
  end

  def self.refresh!
    Rails.cache.delete(CACHE_KEY)
    cached_feed
  end

  def generate_and_process_feed
    raw = FeedGeneratorAgent.new(nil).generate
    process_feed_items(raw[:feed_items] || [])
  end

  private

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
