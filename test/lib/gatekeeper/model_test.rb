# frozen_string_literal: true

require "test_helper"

class Gatekeeper::ModelTest < ActiveSupport::TestCase
  test "Post is registered with PostsPolicy" do
    assert_equal PostsPolicy, Gatekeeper.policy_for(Post)
  end

  test "resolves policy from Post instance" do
    post = Post.new
    assert_equal PostsPolicy, Gatekeeper.policy_for(post)
  end

  test "resolves policy from Post relation" do
    relation = Post.where(newsroom: newsrooms(:garrys_list))
    assert_equal PostsPolicy, Gatekeeper.policy_for(relation)
  end

  test "unregistered model raises NoPolicyError" do
    assert_raises(Gatekeeper::NoPolicyError) do
      Gatekeeper.policy_for(Session)
    end
  end
end
