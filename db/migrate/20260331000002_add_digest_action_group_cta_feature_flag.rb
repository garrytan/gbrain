# frozen_string_literal: true

class AddDigestActionGroupCtaFeatureFlag < ActiveRecord::Migration[8.1]
  def up
    FeatureFlag.find_or_create_by!(key: "digest_action_group_cta") do |flag|
      flag.description = "Include action group CTAs in weekly digest emails"
      flag.enabled = true
    end
  end

  def down
    FeatureFlag.find_by(key: "digest_action_group_cta")&.destroy
  end
end
