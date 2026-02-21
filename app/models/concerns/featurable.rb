# Duck-typing concern for homepage rendering.
# Both Post and Story include this to share a common interface
# for featured positions (hero, headlines, cards).
module Featurable
  extend ActiveSupport::Concern

  # Display title for homepage cards
  def featured_title
    raise NotImplementedError, "#{self.class}#featured_title"
  end

  # Short summary for homepage cards
  def featured_tldr
    raise NotImplementedError, "#{self.class}#featured_tldr"
  end

  # URL for the featured image (or nil)
  def featured_image_url
    raise NotImplementedError, "#{self.class}#featured_image_url"
  end

  # Path to the detail page
  def featured_path
    raise NotImplementedError, "#{self.class}#featured_path"
  end

  # :post or :story — used for rendering different card partials
  def featured_type
    raise NotImplementedError, "#{self.class}#featured_type"
  end

  # Channels for badge display
  def featured_channels
    channels
  end
end
