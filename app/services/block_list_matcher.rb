class BlockListMatcher
  CONFIDENCE_LEVELS = %w[high medium].freeze

  Match = Struct.new(:blocked_account, :confidence, :match_type, keyword_init: true)

  # Check a user against the block list
  # Returns array of Match structs sorted by confidence (high first)
  def self.check_user(user)
    return [] unless user

    matches = []

    # X handle match (high confidence)
    if user.x_handle.present?
      handle = user.x_handle.strip.delete_prefix("@").downcase
      blocked = BlockedAccount.where("LOWER(username) = ?", handle).to_a
      blocked.each do |ba|
        matches << Match.new(blocked_account: ba, confidence: "high", match_type: "x_handle")
      end
    end

    # Name exact match (medium confidence)
    if user.name.present?
      name = user.name.strip.downcase
      blocked = BlockedAccount.hydrated.where("LOWER(TRIM(display_name)) = ?", name).to_a
      blocked.each do |ba|
        # Skip if already matched by handle
        next if matches.any? { |m| m.blocked_account.id == ba.id }
        matches << Match.new(blocked_account: ba, confidence: "medium", match_type: "name")
      end
    end

    # Sort: high confidence first
    matches.sort_by { |m| m.confidence == "high" ? 0 : 1 }
  end
end
