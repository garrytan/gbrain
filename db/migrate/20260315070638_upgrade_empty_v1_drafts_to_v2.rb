class UpgradeEmptyV1DraftsToV2 < ActiveRecord::Migration[8.1]
  def up
    # Upgrade v1 draft memberships with no essay data to v2 (conversational onboarding).
    # Users who partially filled in essays stay on v1 to preserve their work.
    Membership.where(status: "draft", membership_version: 1)
      .where(grew_up: [nil, ""], civic_anger_story: [nil, ""],
             most_broken: [nil, ""], influential_leader: [nil, ""])
      .update_all(membership_version: 2)
  end

  def down
    # Revert: set all v2 drafts back to v1 (safe — v2 drafts with no essays are harmless either way)
    Membership.where(status: "draft", membership_version: 2)
      .where(grew_up: [nil, ""], civic_anger_story: [nil, ""],
             most_broken: [nil, ""], influential_leader: [nil, ""])
      .update_all(membership_version: 1)
  end
end
