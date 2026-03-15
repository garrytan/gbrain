# frozen_string_literal: true

require "test_helper"

class NewsroomTest < ActiveSupport::TestCase
  test "GL newsroom exists in fixtures" do
    gl = newsrooms(:garrys_list)
    assert_equal "Garry's List", gl.name
    assert_equal "garrys-list", gl.slug
    assert_equal "GarrysList", gl.outlet
  end

  test "RA newsroom exists in fixtures" do
    ra = newsrooms(:root_access)
    assert_equal "Root Access", ra.name
    assert_equal "root-access", ra.slug
    assert_equal "RootAccess", ra.outlet
  end

  test "outlet_module resolves to the correct outlet" do
    gl = newsrooms(:garrys_list)
    assert_equal Outlets::GarrysList, gl.outlet_module
  end

  test "outlet_module resolves RA" do
    ra = newsrooms(:root_access)
    assert_equal Outlets::RootAccess, ra.outlet_module
  end

  test "validates name presence" do
    nr = Newsroom.new(slug: "test", outlet: "Test")
    refute nr.valid?
    assert_includes nr.errors[:name], "can't be blank"
  end

  test "validates slug uniqueness" do
    nr = Newsroom.new(name: "Dupe", slug: "garrys-list", outlet: "Dupe")
    refute nr.valid?
    assert_includes nr.errors[:slug], "has already been taken"
  end

  test "validates outlet uniqueness" do
    nr = Newsroom.new(name: "Dupe", slug: "dupe", outlet: "GarrysList")
    refute nr.valid?
    assert_includes nr.errors[:outlet], "has already been taken"
  end

  test "has_many posts" do
    gl = newsrooms(:garrys_list)
    assert_includes gl.posts, posts(:published_post)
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

  test "for_homepage returns all when Current.newsroom is nil" do
    Current.newsroom = nil
    assert Post.for_homepage.count > 0
  end
end
