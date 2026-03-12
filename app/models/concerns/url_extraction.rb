# frozen_string_literal: true

# Shared URL extraction from free-form text.
# Fixes trailing punctuation issues from naive \S+ matching.
#
# Include in models that have text fields with embedded URLs
# (Post#user_prompt, VideoGen#instructions).
module UrlExtraction
  extend ActiveSupport::Concern

  def extract_urls_from_text(text)
    return [] if text.blank?
    urls = text.scan(%r{https?://[^\s<>\[\]]+})
    urls.map { |url| strip_trailing_punctuation(url) }.uniq
  end

  private

  def strip_trailing_punctuation(url)
    # Strip common trailing punctuation that gets captured by the regex
    url = url.sub(/[.,;:!?>]+\z/, "")
    # Handle balanced parentheses: don't strip ) if there's a matching (
    # This handles Wikipedia URLs like https://en.wikipedia.org/wiki/Foo_(bar)
    while url.end_with?(")") && url.count("(") < url.count(")")
      url = url[0..-2]
    end
    url
  end
end
