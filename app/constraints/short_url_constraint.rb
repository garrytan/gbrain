# Route constraint that matches requests to the short URL domain (gli.st in prod,
# shorturl.garryslist.dev in staging). Returns false in development where
# short_url_host is nil — short link redirects are tested via integration tests.
class ShortUrlConstraint
  def matches?(request)
    AppConstants.short_url_host.present? &&
      request.host == AppConstants.short_url_host
  end
end
