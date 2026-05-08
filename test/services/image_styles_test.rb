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
    ra_gen = Outlets::RootAccess::ImageStyle.generation_style_prompt
    ra_concept = Outlets::RootAccess::ImageStyle.concept_system_prompt(count: 3)

    # GL's defining positive descriptors — must not appear as part of RA's
    # description. (RA's prompts may *forbid* painterly brushwork in their
    # NO-list, so a bare /painterly/ check is too loose; check for GL's
    # specific aesthetic markers instead.)
    refute_match(/Atmospheric Surrealism/i, ra_gen)
    refute_match(/Digital Impressionism/i, ra_gen)
    refute_match(/pastels, chalk, or gouache/i, ra_gen)
    refute_match(/Painterly Strokes:/, ra_gen)        # GL's section header
    refute_match(/Sketch-like Elements:/, ra_gen)     # GL's section header

    refute_match(/Atmospheric Surrealism/i, ra_concept)
    refute_match(/New Yorker/i, ra_concept)
    refute_match(/Atlantic feature illustrations/i, ra_concept)
    refute_match(/Economist visual essays/i, ra_concept)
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
