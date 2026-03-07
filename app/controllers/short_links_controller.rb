# Handles gli.st/:code redirects. Inherits from ActionController::Base to skip
# all auth filters — short URL redirects must be instant and public.
#
#   GET gli.st/abc12345?c=ATTRIBUTION_TOKEN
#     → look up ShortLink by code
#     → decode ?c= for user attribution (optional)
#     → enqueue click recording (async, never blocks redirect)
#     → 302 redirect to original URL
#
class ShortLinksController < ActionController::Base
  before_action :prevent_caching

  def root
    redirect_to "https://#{AppConstants.site_host}", allow_other_host: true
  end

  def redirect
    short_link = ShortLink.find_by(code: params[:code])

    unless short_link
      redirect_to "https://#{AppConstants.site_host}", allow_other_host: true
      return
    end

    attribution = ClickAttribution.decode(params[:c]) if params[:c].present?

    begin
      RecordLinkClickJob.perform_later(
        short_link.id,
        attribution&.dig(:user_id),
        attribution&.dig(:user_email_id),
        request.remote_ip,
        request.user_agent&.truncate(500),
        request.referer&.truncate(2000)
      )
    rescue => e
      Rails.logger.error("[ShortLink] Failed to enqueue click recording: #{e.class} #{e.message}")
    end

    redirect_to short_link.original_url, allow_other_host: true, status: :found
  end

  private

  def prevent_caching
    response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate"
  end
end
