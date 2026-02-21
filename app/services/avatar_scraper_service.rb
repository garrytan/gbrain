require "open-uri"

# Downloads and attaches user avatars from social connection profile images.
#
# Never overwrites an existing avatar. Prefers LinkedIn over X.
# Used in two contexts:
#   1. OAuth callbacks (sync, with rescue) — sets avatar on first connect
#   2. Rake task backfill — bulk scrape for users who connected before this feature
#
class AvatarScraperService
  DOWNLOAD_TIMEOUT = 10 # seconds

  # @param user [User] the user to scrape avatar for
  # @return [Boolean] true if avatar was attached, false otherwise
  def self.scrape_for_user(user)
    new(user).scrape
  end

  # @param user [User] the user to find best avatar URL for
  # @return [String, nil] the best available avatar URL
  def self.best_avatar_url(user)
    new(user).best_avatar_url
  end

  def initialize(user)
    @user = user
  end

  def scrape
    return false if @user.avatar.attached?

    url = best_avatar_url
    return false if url.blank?

    io = URI.open(url, open_timeout: DOWNLOAD_TIMEOUT, read_timeout: DOWNLOAD_TIMEOUT) # rubocop:disable Security/Open
    content_type = io.content_type || "image/jpeg"
    extension = content_type.split("/").last.sub("jpeg", "jpg")

    @user.avatar.attach(
      io: io,
      filename: "avatar_#{@user.id}.#{extension}",
      content_type: content_type
    )

    true
  rescue OpenURI::HTTPError, SocketError, Timeout::Error, Errno::ECONNREFUSED, StandardError => e
    Rails.logger.warn("[AvatarScraperService] Failed for user ##{@user.id}: #{e.class} - #{e.message}")
    false
  end

  def best_avatar_url
    # Prefer LinkedIn over X
    linkedin_url = linkedin_avatar_url
    return linkedin_url if linkedin_url.present?

    x_avatar_url
  end

  private

  def linkedin_avatar_url
    connection = @user.social_connections.active.linkedin.first
    connection&.profile_image_url.presence
  end

  def x_avatar_url
    connection = @user.social_connections.active.x.first
    url = connection&.profile_image_url.presence
    return nil unless url

    # X profile images use _normal suffix for 48x48 thumbnails.
    # Remove it to get the original (full-size) image.
    url.gsub("_normal", "")
  end
end
