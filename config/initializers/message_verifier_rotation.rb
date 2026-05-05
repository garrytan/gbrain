# secret_key_base rotation: when a vault contains `previous_secret_key_base`,
# accept tokens signed under the old key during the rotation window. Covers
# magic links, unsubscribe tokens, RSVP/waitlist tokens, draft_review tokens,
# signed GlobalIDs, ActiveStorage signed URLs, etc. Cookies/sessions are not
# rotated — users will re-login.
#
# TODO(2026-05-19): Remove `previous_secret_key_base` from both vaults after
# the 2-week rotation window closes. See MAINTENANCE.md "Secret rotation".
Rails.application.config.after_initialize do |app|
  prev = app.credentials.previous_secret_key_base
  app.message_verifiers.rotate(secret_key_base: prev) if prev.present?
end
