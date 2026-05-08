require "test_helper"

class ImageStylesTest < ActiveSupport::TestCase
  test "GarrysList style exposes the expected interface" do
    assert_equal "garrys_list", Outlets::GarrysList::ImageStyle.key
    assert_match(/Atmospheric Surrealism/, Outlets::GarrysList::ImageStyle.generation_style_prompt)
    assert_match(/New Yorker/i, Outlets::GarrysList::ImageStyle.concept_system_prompt(count: 3))
    assert_match(/exactly 3 concepts/, Outlets::GarrysList::ImageStyle.concept_system_prompt(count: 3))
    assert_match(/New Yorker/i, Outlets::GarrysList::ImageStyle.fast_critical_line)
  end

  test "for_post returns GarrysList for posts in the GL newsroom" do
    post = posts(:published_post)
    assert_equal Outlets::GarrysList::ImageStyle, ImageStyles.for_post(post)
  end

  test "for_post falls back to GarrysList when post or newsroom is nil" do
    assert_equal Outlets::GarrysList::ImageStyle, ImageStyles.for_post(nil)
    post = Post.new
    assert_equal Outlets::GarrysList::ImageStyle, ImageStyles.for_post(post)
  end

  test "for_newsroom delegates to newsroom.image_style" do
    assert_equal Outlets::GarrysList::ImageStyle, ImageStyles.for_newsroom(newsrooms(:garrys_list))
    assert_equal Outlets::GarrysList::ImageStyle, ImageStyles.for_newsroom(nil)
  end
end
