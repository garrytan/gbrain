# frozen_string_literal: true

# Per-outlet comment configuration. Outlets opt in by defining a
# `comments` method that returns an `Outlets::Comments`; nil means
# comments are disabled for the outlet (no UI, no controller writes).
#
# Today the config is empty — presence of the object is the toggle.
# Future fields can land here (e.g., moderation policy, rate limits,
# anonymous-allowed) without changing the call shape in views.
class Outlets::Comments
end
