require "test_helper"

class ImageStylesTest < ActiveSupport::TestCase
  test "GarrysList style exposes the expected interface" do
    assert_equal "garrys_list", Outlets::GarrysList::ImageStyle.key
    assert_match(/Atmospheric Surrealism/, Outlets::GarrysList::ImageStyle.generation_style_prompt)
    assert_match(/New Yorker/i, Outlets::GarrysList::ImageStyle.concept_system_prompt(count: 3))
    assert_match(/exactly 3 concepts/, Outlets::GarrysList::ImageStyle.concept_system_prompt(count: 3))
    assert_match(/New Yorker/i, Outlets::GarrysList::ImageStyle.fast_critical_line)
  end

  test "RootAccess style exposes the expected interface" do
    assert_equal "root_access", Outlets::RootAccess::ImageStyle.key
    assert_match(/8-bit|pixel art|gameplay screen/i, Outlets::RootAccess::ImageStyle.generation_style_prompt)
    assert_match(/NES/i, Outlets::RootAccess::ImageStyle.concept_system_prompt(count: 3))
    assert_match(/exactly 3 concepts/, Outlets::RootAccess::ImageStyle.concept_system_prompt(count: 3))
    assert_match(/NES/i, Outlets::RootAccess::ImageStyle.fast_critical_line)
  end

  test "RootAccess style does not borrow GL surrealism language" do
    refute_match(/Atmospheric Surrealism/i, Outlets::RootAccess::ImageStyle.generation_style_prompt)
    refute_match(/painterly/i, Outlets::RootAccess::ImageStyle.generation_style_prompt)
    refute_match(/painterly texture/i, Outlets::RootAccess::ImageStyle.concept_system_prompt(count: 3))
  end

  test "for_post returns GarrysList for posts in the GL newsroom" do
    post = posts(:published_post)
    assert_equal Outlets::GarrysList::ImageStyle, ImageStyles.for_post(post)
  end

  test "for_post returns RootAccess for posts in the RA newsroom" do
    post = posts(:published_post)
    post.newsroom = newsrooms(:root_access)
    assert_equal Outlets::RootAccess::ImageStyle, ImageStyles.for_post(post)
  end

  test "for_post falls back to GarrysList when post or newsroom is nil" do
    assert_equal Outlets::GarrysList::ImageStyle, ImageStyles.for_post(nil)
    post = Post.new
    assert_equal Outlets::GarrysList::ImageStyle, ImageStyles.for_post(post)
  end

  test "for_newsroom delegates to newsroom.image_style" do
    assert_equal Outlets::GarrysList::ImageStyle, ImageStyles.for_newsroom(newsrooms(:garrys_list))
    assert_equal Outlets::RootAccess::ImageStyle, ImageStyles.for_newsroom(newsrooms(:root_access))
    assert_equal Outlets::GarrysList::ImageStyle, ImageStyles.for_newsroom(nil)
  end
end
