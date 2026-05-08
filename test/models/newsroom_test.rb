# frozen_string_literal: true

require "test_helper"

class NewsroomTest < ActiveSupport::TestCase
  test "GL newsroom exists in fixtures" do
    gl = newsrooms(:garrys_list)
    assert_equal "Garry's List", gl.name
    assert_equal "garrys-list", gl.slug
    assert_equal "GarrysList", gl.outlet_module
  end

  test "RA newsroom exists in fixtures" do
    ra = newsrooms(:root_access)
    assert_equal "Root Access", ra.name
    assert_equal "root-access", ra.slug
    assert_equal "RootAccess", ra.outlet_module
  end

  test "outlet resolves to the correct outlet" do
    gl = newsrooms(:garrys_list)
    assert_equal Outlets::GarrysList, gl.outlet
  end

  test "outlet resolves RA" do
    ra = newsrooms(:root_access)
    assert_equal Outlets::RootAccess, ra.outlet
  end

  test "validates name presence" do
    nr = Newsroom.new(slug: "test", outlet_module: "Test")
    refute nr.valid?
    assert_includes nr.errors[:name], "can't be blank"
  end

  test "validates slug uniqueness" do
    nr = Newsroom.new(name: "Dupe", slug: "garrys-list", outlet_module: "Dupe")
    refute nr.valid?
    assert_includes nr.errors[:slug], "has already been taken"
  end

  test "validates outlet_module uniqueness" do
    nr = Newsroom.new(name: "Dupe", slug: "dupe", outlet_module: "GarrysList")
    refute nr.valid?
    assert_includes nr.errors[:outlet_module], "has already been taken"
  end

  test "has_many posts" do
    gl = newsrooms(:garrys_list)
    assert_includes gl.posts, posts(:published_post)
  end

  test "theme returns a Newsroom::Theme" do
    gl = newsrooms(:garrys_list)
    assert_instance_of Newsroom::Theme, gl.theme
  end

  test "theme delegates to outlet module" do
    gl = newsrooms(:garrys_list)
    assert_equal Outlets::GarrysList.logo_dark, gl.theme.logo_dark
    assert_equal Outlets::GarrysList.site_name, gl.theme.site_name
    assert_equal Outlets::GarrysList.accent_color, gl.theme.accent_color
  end

  test "image_style delegates to outlet" do
    assert_equal Outlets::GarrysList::ImageStyle, newsrooms(:garrys_list).image_style
    assert_equal Outlets::RootAccess::ImageStyle, newsrooms(:root_access).image_style
  end
end

class NewsroomThemeTest < ActiveSupport::TestCase
  test "GL theme has correct values" do
    theme = Newsroom::Theme.new(Outlets::GarrysList)
    assert_equal "garrys_list/images/logo-dark.png", theme.logo_dark
    assert_equal "Garry's List", theme.site_name
    assert_equal "#A5432E", theme.accent_color
  end

  test "RA theme has correct values" do
    theme = Newsroom::Theme.new(Outlets::RootAccess)
    assert_equal "root_access/images/logo-dark.png", theme.logo_dark
    assert_equal "Root Access", theme.site_name
    assert_equal "#ff6600", theme.accent_color
  end

  test "to_admin_css outputs CSS custom properties" do
    theme = Newsroom::Theme.new(Outlets::GarrysList)
    css = theme.to_admin_css
    assert_includes css, ":root {"
    assert_includes css, "--admin-sidebar-bg:"
    assert_includes css, "--admin-content-bg:"
    assert_includes css, "--admin-accent:"
    assert_includes css, "--admin-text-primary:"
  end

  test "GL and RA produce different admin CSS" do
    gl_css = Newsroom::Theme.new(Outlets::GarrysList).to_admin_css
    ra_css = Newsroom::Theme.new(Outlets::RootAccess).to_admin_css
    refute_equal gl_css, ra_css
    assert_includes gl_css, "#2F2C27"   # GL sidebar
    assert_includes ra_css, "#0a0a0a"   # RA sidebar
  end
end

class PostNewsroomTest < ActiveSupport::TestCase
  test "post defaults to Current.newsroom on create" do
    ra = newsrooms(:root_access)
    Current.newsroom = ra
    post = Post.create!(title: "RA Post", author: users(:admin_user))
    assert_equal ra, post.newsroom
  end

  test "post defaults to GL when Current.newsroom is nil" do
    Current.newsroom = nil
    post = Post.create!(title: "Fallback Post", author: users(:admin_user))
    assert_equal newsrooms(:garrys_list), post.newsroom
  end

  test "post keeps explicitly set newsroom" do
    ra = newsrooms(:root_access)
    post = Post.create!(title: "Explicit", author: users(:admin_user), newsroom: ra)
    assert_equal ra, post.newsroom
  end

  test "for_homepage scopes by Current.newsroom" do
    gl = newsrooms(:garrys_list)
    ra = newsrooms(:root_access)

    # Create an RA post
    ra_post = Post.create!(title: "RA Story", author: users(:admin_user), newsroom: ra, status: "published", published_at: Time.current)

    Current.newsroom = gl
    refute_includes Post.for_homepage, ra_post

    Current.newsroom = ra
    assert_includes Post.for_homepage, ra_post
  end

  test "for_homepage returns nothing when newsroom is nil" do
    Current.newsroom = nil
    assert_equal 0, Post.for_homepage.count
  end
end
