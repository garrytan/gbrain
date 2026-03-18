# frozen_string_literal: true

require "test_helper"

class Gatekeeper::RegistryTest < ActiveSupport::TestCase
  setup do
    @registry = Gatekeeper::Registry.new
    @registry.register(Post, PostsPolicy)
  end

  test "resolves from a class" do
    assert_equal PostsPolicy, @registry.policy_for(Post)
  end

  test "resolves from an instance" do
    post = Post.new
    assert_equal PostsPolicy, @registry.policy_for(post)
  end

  test "resolves from a relation" do
    assert_equal PostsPolicy, @registry.policy_for(Post.all)
  end

  test "raises NoPolicyError for unregistered model" do
    assert_raises(Gatekeeper::NoPolicyError) do
      @registry.policy_for(User)
    end
  end
end
