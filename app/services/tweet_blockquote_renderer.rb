# Renders {{blockquote:URL|text}} embeds for LLM editorial curation of tweet excerpts.
# Uses TweetEmbedRenderer.render_tweet_aside for shared X-style card design.
class TweetBlockquoteRenderer
  class << self
    include ApplicationHelper

    def render(text, url:, post: nil, bundle: nil, preloaded_source: nil)
      # Strip leading/trailing quotes - LLM sometimes includes them
      cleaned_text = text.to_s.gsub(/\A["'"]+|["'"]+\z/, "").strip
      rendered_text = inline_markdown(cleaned_text)

      # Look up author info from cached tweet data
      tweet_id = url[/status\/(\d+)/, 1]
      tweet_data = TweetEmbedRenderer.find_cached_tweet(tweet_id, bundle: bundle, url: url, preloaded_source: preloaded_source) || {
        author_username: url.match(%r{(?:twitter|x)\.com/(\w+)/status/})&.[](1),
        likes: nil
      }

      TweetEmbedRenderer.render_tweet_aside(rendered_text, tweet_data, url)
    end
  end
end
