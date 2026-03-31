class AddEmailImagesAndLinkShorteningFlags < ActiveRecord::Migration[8.0]
  def up
    FeatureFlag.find_or_create_by!(key: "email_images") do |f|
      f.enabled = true
      f.description = "When disabled, strips images from all outbound emails"
    end
    FeatureFlag.find_or_create_by!(key: "email_link_shortening") do |f|
      f.enabled = true
      f.description = "When disabled, keeps full URLs instead of gli.st short links in emails"
    end
  end

  def down
    FeatureFlag.where(key: %w[email_images email_link_shortening]).delete_all
  end
end
