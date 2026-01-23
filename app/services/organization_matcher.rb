class OrganizationMatcher
  # Find an organization that matches the given URL based on url_patterns
  def self.find_for_url(url)
    return nil if url.blank?

    uri = begin
      URI.parse(url)
    rescue URI::InvalidURIError
      return nil
    end

    Organization.find_each do |org|
      next if org.url_patterns.blank?

      org.url_patterns.each do |pattern|
        case pattern["type"]
        when "domain"
          return org if domain_matches?(uri.host, pattern["pattern"])
        when "regex"
          return org if url.match?(Regexp.new(pattern["pattern"], Regexp::IGNORECASE))
        end
      end
    end

    nil
  end

  # Check if a domain pattern matches a host
  # Supports wildcards like "*.substack.com"
  def self.domain_matches?(host, pattern)
    return false if host.blank? || pattern.blank?

    host = host.downcase.sub(/^www\./, "")
    pattern = pattern.downcase

    if pattern.start_with?("*.")
      # Wildcard pattern: *.substack.com matches foo.substack.com
      suffix = pattern[2..]  # Remove "*."
      host.end_with?(suffix) || host == suffix
    else
      # Exact domain match
      host == pattern || host == "www.#{pattern}"
    end
  end

  # Match a URL to an organization and return match details
  def self.match_details(url)
    return nil if url.blank?

    uri = begin
      URI.parse(url)
    rescue URI::InvalidURIError
      return nil
    end

    Organization.find_each do |org|
      next if org.url_patterns.blank?

      org.url_patterns.each do |pattern|
        matched = case pattern["type"]
        when "domain"
          domain_matches?(uri.host, pattern["pattern"])
        when "regex"
          url.match?(Regexp.new(pattern["pattern"], Regexp::IGNORECASE))
        else
          false
        end

        if matched
          return {
            organization: org,
            pattern_type: pattern["type"],
            pattern: pattern["pattern"],
            affinity_score: org.gl_affinity_score
          }
        end
      end
    end

    nil
  end

  # Suggest URL patterns based on a publication's content sources
  def self.suggest_patterns_for_publication(publication)
    urls = publication.content_sources.pluck(:source_url)
    return [] if urls.blank?

    domains = urls.filter_map do |url|
      uri = URI.parse(url)
      uri.host&.downcase&.sub(/^www\./, "")
    rescue URI::InvalidURIError
      nil
    end

    domain_counts = domains.tally.sort_by { |_, count| -count }

    domain_counts.first(3).map do |domain, count|
      { "type" => "domain", "pattern" => domain, "example_count" => count }
    end
  end
end
