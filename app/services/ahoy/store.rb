# frozen_string_literal: true

# The Ahoy store. Ahoy instantiates Ahoy::Store.new per tracker and routes
# all visit/event writes through it. We extend the default DatabaseStore to:
#
#   1. Stamp newsroom_id from Current.newsroom
#   2. Scrub token query params from landing_page before it hits the DB
#
# Current.newsroom is set in ApplicationController#set_current_outlet from
# the request hostname. Always non-nil for normal request traffic, nil for
# jobs/non-request contexts (where Ahoy doesn't track anyway).
#
# Token scrubbing matters because magic-link, password-reset, unsubscribe,
# RSVP, and draft-review URLs carry single-use credentials in the path
# (e.g. /auth/magic_link/abc123). Without scrubbing, those tokens get
# persisted verbatim in ahoy_visits.landing_page for the retention window.
#
# Redaction patterns are derived from Rails.application.routes at boot.
# Any route with a :token path segment is covered automatically — routes.rb
# is the single source of truth, so adding a new token-bearing route can't
# drift past the scrubber.
module Ahoy
  class Store < Ahoy::DatabaseStore
    # Per-route regex built from the path spec. Each pattern has a named
    # capture `token` marking the segment to redact. Memoized at class level
    # because the route table doesn't change after boot.
    def self.token_path_patterns
      @token_path_patterns ||= Rails.application.routes.routes.filter_map do |route|
        next unless route.path.required_names.include?("token")
        build_pattern(route.path.spec.to_s)
      end.uniq
    end

    # Both anchors are load-bearing: \A stops `/foo/:token` from matching
    # `/prefix/foo/X`, and \z stops `/foo/:token` from matching
    # `/foo/one_click/X` (which is a different, more specific route).
    def self.build_pattern(template)
      template = template.sub(/\(\.:format\)\z/, "")
      pattern = +"\\A"
      cursor = 0
      template.scan(/:(\w+)/) do
        m = Regexp.last_match
        pattern << Regexp.escape(template[cursor...m.begin(0)])
        pattern << (m[1] == "token" ? "(?<token>[^/]+)" : "[^/]+")
        cursor = m.end(0)
      end
      pattern << Regexp.escape(template[cursor..])
      pattern << "\\z"
      Regexp.new(pattern)
    end

    # Pure functions — no tracker state touched. Public so tests can exercise
    # the scrubbing without instantiating Ahoy::DatabaseStore (which needs a
    # full tracker).
    #
    # We don't round-trip through `uri.path=` because `[` and `]` aren't
    # legal in a URI path per RFC 3986 and the setter raises on them. The
    # placeholder is deliberately human-readable in the stored URL, so we
    # rebuild the URL string by concat instead.
    def self.scrub(url)
      uri = URI.parse(url)
      return url if uri.path.nil? || uri.path.empty?
      scrubbed_path = redact_token(uri.path)
      return url if scrubbed_path.equal?(uri.path)
      userinfo = uri.userinfo ? "#{uri.userinfo}@" : ""
      port = (uri.port && uri.port != uri.default_port) ? ":#{uri.port}" : ""
      query = uri.query ? "?#{uri.query}" : ""
      fragment = uri.fragment ? "##{uri.fragment}" : ""
      "#{uri.scheme}://#{userinfo}#{uri.host}#{port}#{scrubbed_path}#{query}#{fragment}"
    rescue URI::InvalidURIError
      url
    end

    def self.redact_token(path)
      token_path_patterns.each do |pattern|
        if (match = pattern.match(path))
          return path[0...match.begin(:token)] + "[REDACTED]" + path[match.end(:token)..]
        end
      end
      path
    end

    # Drop visits where we can't attribute traffic to a newsroom. Untagged
    # visits would inflate site-wide totals without contributing to any
    # newsroom's funnel, so they're worse than nothing — they hide bugs in
    # the resolver. Sentry warning lets us see when (and why) it happens.
    def track_visit(data)
      newsroom = Current.newsroom
      return self.class.warn_dropped(:visit, data) if newsroom.nil?
      data = data.merge(newsroom_id: newsroom.id)
      data[:landing_page] = self.class.scrub(data[:landing_page]) if data[:landing_page]
      data[:referrer] = self.class.scrub(data[:referrer]) if data[:referrer]
      super(data)
    end

    def track_event(data)
      newsroom = Current.newsroom
      return self.class.warn_dropped(:event, data) if newsroom.nil?
      super(data.merge(newsroom_id: newsroom.id))
    end

    # Pure payload builder so tests can assert on message/level/extra
    # without stubbing Sentry. `warn_dropped` just dispatches.
    def self.dropped_payload(kind, data)
      {
        message: "Ahoy #{kind} dropped: Current.newsroom is nil",
        level: :warning,
        extra: {
          kind: kind,
          landing_page: data[:landing_page],
          referrer: data[:referrer],
          user_agent: data[:user_agent],
          name: data[:name]
        }.compact
      }
    end

    def self.warn_dropped(kind, data)
      return unless defined?(Sentry)
      payload = dropped_payload(kind, data)
      Sentry.capture_message(payload[:message], level: payload[:level], extra: payload[:extra])
      nil
    end
  end
end
