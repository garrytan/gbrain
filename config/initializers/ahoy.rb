# frozen_string_literal: true

# Ahoy configuration. First-party analytics, all data in our own analytics
# database. No third-party tracker, no ad-block proxy, no CSP carveouts.
#
# Bot filtering, geocoding-off, and bot-detection-v2 are Ahoy defaults as of
# v5. The only non-default we set is IP masking (drops the last octet of
# IPv4, last 80 bits of IPv6 before storage).
#
# Ahoy::Store is defined in app/services/ahoy/store.rb — it stamps
# newsroom_id from Current.newsroom on every visit and event.

Ahoy.mask_ips = true
